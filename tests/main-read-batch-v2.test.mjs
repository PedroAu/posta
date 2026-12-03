import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {withMainReadBatch, computeMainCheckpointV2Gateway, captureMainCheckpointV2ReadRoots, beginMainCheckpointV2Mutation, assertMainCheckpointV2GatewayDatabase} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {readScheduleMaterializationBatchV2} from '../server/intake/schedule-materialization-v2.mjs';

function run(fn) {
 const f=createScheduleV2Fixture();
 try {
  f.db.exec('BEGIN');
  const root=computeMainCheckpointV2Gateway(f.gateway).commitment;
  const receipt=captureMainCheckpointV2ReadRoots(f.gateway,{expectedGlobalRoot:root});
  fn(f,receipt,root);
 } finally {if(f.db.isTransaction)f.db.exec('ROLLBACK');f.close();}
}
test('fixed synchronous batch proves the domain and revokes its readers on return',()=>run((f,receipt)=>{
 let checks=0;
 const result=withMainReadBatch(f.gateway,receipt,{kind:'schedule-materialization',args:f.args,assertFence:()=>{checks++;return true;}});
 assert.equal(result.intent.id,f.intent.id);assert.ok(checks>10);
 assert.throws(()=>result.read.one('read_intents_id_v1',[{type:'text',value:Buffer.from(f.intent.id)}]));
 assert.equal(assertMainCheckpointV2GatewayDatabase(f.gateway,f.db),true);
 assert.throws(()=>assertMainCheckpointV2GatewayDatabase(f.gateway,{}));
 assert.throws(()=>readScheduleMaterializationBatchV2(f.db,f.args,{gateway:f.gateway,receipt,batchToken:{}}));
}));
test('batch accepts only fixed dispatch data and an original receipt',()=>run((f,receipt)=>{
 const request={kind:'schedule-materialization',args:f.args};
 assert.throws(()=>withMainReadBatch(f.gateway,{},request));
 assert.throws(()=>withMainReadBatch(f.gateway,receipt,{...request,callback:()=>true}));
 assert.throws(()=>withMainReadBatch(f.gateway,receipt,{...request,kind:'sql'}));
 let invoked=false;
 assert.throws(()=>withMainReadBatch(f.gateway,receipt,{get kind(){invoked=true;return request.kind;},args:f.args}));
 assert.equal(invoked,false);
}));
test('lost or asynchronous fence produces no decision and nested mutation is refused',()=>run((f,receipt,root)=>{
 let checks=0;
 assert.throws(()=>withMainReadBatch(f.gateway,receipt,{kind:'schedule-materialization',args:f.args,assertFence:()=>++checks<4}));
 assert.equal(checks,4);
 assert.throws(()=>withMainReadBatch(f.gateway,receipt,{kind:'schedule-materialization',args:f.args,assertFence:async()=>true}));
 const result=withMainReadBatch(f.gateway,receipt,{kind:'schedule-materialization',args:f.args,assertFence:()=>{
  assert.throws(()=>beginMainCheckpointV2Mutation(f.gateway,root));return true;
 }});
 assert.equal(result.intent.id,f.intent.id);
 assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);
}));
test('SQLite change counters are connection-local and a read transaction retains its snapshot',()=>{
 const dir=mkdtempSync(join(tmpdir(),'posta-read-version-'));
 const a=new DatabaseSync(join(dir,'main.sqlite')),b=new DatabaseSync(join(dir,'main.sqlite'));
 try {
  a.exec('PRAGMA journal_mode=WAL; CREATE TABLE sample(id INTEGER PRIMARY KEY)');
  const changes=()=>a.prepare('SELECT total_changes() n').get().n;
  const version=()=>a.prepare('PRAGMA data_version').get().data_version;
  a.exec('BEGIN');assert.equal(a.prepare('SELECT count(*) n FROM sample').get().n,0);
  const original=version(),local=changes();
  b.exec('INSERT INTO sample VALUES(1)');
  assert.equal(changes(),local);assert.equal(version(),original);
  assert.equal(a.prepare('SELECT count(*) n FROM sample').get().n,0);
  a.exec('COMMIT');assert.notEqual(version(),original);assert.equal(changes(),local);
  assert.equal(a.prepare('SELECT count(*) n FROM sample').get().n,1);
 } finally {a.close();b.close();rmSync(dir,{recursive:true,force:true});}
});

test('active mutation permits read batch only before its first write, even after savepoint rollback',()=>{
 for(const rollback of [false,true])run((f,receipt,root)=>{
  beginMainCheckpointV2Mutation(f.gateway,root);
  assert.equal(withMainReadBatch(f.gateway,receipt,{kind:'schedule-materialization',args:f.args}).intent.id,f.intent.id);
  if(rollback)f.db.exec('SAVEPOINT changed');
  f.db.prepare("INSERT INTO meta VALUES('read-order-probe','changed')").run();
  if(rollback)f.db.exec('ROLLBACK TO changed; RELEASE changed');
  assert.throws(()=>withMainReadBatch(f.gateway,receipt,{kind:'schedule-materialization',args:f.args}));
 });
});
