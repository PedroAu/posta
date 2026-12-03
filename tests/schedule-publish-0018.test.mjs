import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createPublish0018Fixture} from './helpers/publish-0018-fixture.mjs';
import {prepareScheduleMaterializationV2,inspectScopedScheduleWriteSetV2,resolveScopedScheduleWriteStepV2,applyScheduleMaterializationV2} from '../server/intake/schedule-materialization-v2.mjs';
import {beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,computeMainCheckpointV2Gateway,verifyMainCheckpointV2GatewayReadSet} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {supportsSchedulePublishSchemaV2} from '../server/intake/schedule-publish-schema-v2.mjs';
import {canonicalRowV2} from '../server/intake/authenticated-row-multiset-v2.mjs';
const encode=(db,table,row)=>canonicalRowV2(db.prepare(`PRAGMA table_info("${table}")`).all().map(({name})=>row[name]===null?{type:'null',value:null}:typeof row[name]==='string'?{type:'text',value:Buffer.from(row[name])}:{type:'integer',value:Buffer.from(String(row[name]))})).toString('hex');
const snapshot=(db,tables)=>new Map(tables.map(table=>[table,db.prepare(`SELECT * FROM "${table}"`).all().map(row=>encode(db,table,row)).sort()]));
for(const absentControl of [false,true])test(`0018 publish proves control ${absentControl?'absence':'old row'} and matches full business-row oracle with rollback`,async()=>{
 const f=await createPublish0018Fixture({absentControl});try{
  f.advance();const old=f.db.prepare('SELECT * FROM campaign_queue_control_state WHERE tenant=? AND campaign=?').get('tenant','campaign');
  f.db.exec('BEGIN');const root=computeMainCheckpointV2Gateway(f.gateway).commitment,p=f.proof(),plan=prepareScheduleMaterializationV2(f.db,f.args,p);
  assert.equal(resolveScopedScheduleWriteStepV2(plan.decision,f.gateway),'publish');const oracle=inspectScopedScheduleWriteSetV2(f.db,plan.decision,p);
  const control=oracle.changes.filter(row=>row.table==='campaign_queue_control_state');assert.equal(control.length,absentControl?1:2);assert.ok(!oracle.changes.some(row=>row.table==='campaign_queue_control_operations'));
  const tables=[...new Set(oracle.changes.map(row=>row.table))],before=snapshot(f.db,tables),model=new Map([...before].map(([table,rows])=>[table,[...rows]]));
  for(const change of oracle.changes){const rows=model.get(change.table),value=change.row.toString('hex');if(change.kind==='insert')rows.push(value);else{const at=rows.indexOf(value);assert.notEqual(at,-1);rows.splice(at,1);}}for(const rows of model.values())rows.sort();
  beginMainCheckpointV2Mutation(f.gateway,root);assert.equal(applyScheduleMaterializationV2(f.db,plan.decision,p).queued,3);const next=finishMainCheckpointV2Mutation(f.gateway).commitment;
  assert.deepEqual(snapshot(f.db,tables),model);assert.equal(verifyMainCheckpointV2GatewayReadSet(f.gateway).commitment,next);assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);
  assert.equal(f.db.prepare('SELECT version FROM campaign_queue_control_state WHERE tenant=? AND campaign=?').get('tenant','campaign').version,old?old.version+1:0);
  f.db.exec('ROLLBACK');assert.deepEqual(snapshot(f.db,tables),before);f.db.exec('BEGIN');assert.equal(computeMainCheckpointV2Gateway(f.gateway).commitment,root);assert.throws(()=>inspectScopedScheduleWriteSetV2(f.db,plan.decision,f.proof()));f.db.exec('ROLLBACK');
  const prepare=DatabaseSync.prototype.prepare;try{DatabaseSync.prototype.prepare=function(sql){assert.ok(!/\b(?:FROM|JOIN)\s+(?:main\.)?"?campaign_revisions"?\b/i.test(sql));return prepare.call(this,sql);};assert.equal(f.step().step,'publish');}finally{DatabaseSync.prototype.prepare=prepare;}
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n,1);assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,3);
 }finally{f.close();}
});
test('0018 original decision refuses ABA even when status returns to draft; fresh decision binds the new version',async()=>{
 const f=await createPublish0018Fixture();try{f.advance();f.db.exec('BEGIN');const p=prepareScheduleMaterializationV2(f.db,f.args,f.proof());f.db.exec('ROLLBACK');
  for(const status of ['paused','draft'])f.mutate(()=>f.db.prepare('UPDATE campaign_queue_control_state SET status=?,version=version+1 WHERE tenant=? AND campaign=?').run(status,'tenant','campaign'));
  f.db.exec('BEGIN');assert.throws(()=>inspectScopedScheduleWriteSetV2(f.db,p.decision,f.proof()),error=>error.reason==='publication_control_changed');const next=prepareScheduleMaterializationV2(f.db,f.args,f.proof());assert.notEqual(next.authorityId,p.authorityId);f.db.exec('ROLLBACK');assert.equal(f.step().step,'publish');
 }finally{f.close();}
});
test('0018 control paused/cancelled/deleted/terminal, NULL and overflow refuse before publication; maximum safe increment is exact',async()=>{
 const f=await createPublish0018Fixture();try{f.advance();
  for(const status of ['paused','cancelled','deleted','sent','queued',null]){
   f.mutate(()=>f.db.prepare('UPDATE campaign_queue_control_state SET status=? WHERE tenant=? AND campaign=?').run(status,'tenant','campaign'));
   f.db.exec('BEGIN');assert.throws(()=>prepareScheduleMaterializationV2(f.db,f.args,f.proof()),error=>error.reason==='publication_control_changed');f.db.exec('ROLLBACK');
  }
  f.mutate(()=>f.db.prepare("UPDATE campaign_queue_control_state SET status='draft',version=? WHERE tenant=? AND campaign=?").run(Number.MAX_SAFE_INTEGER,'tenant','campaign'));
  f.db.exec('BEGIN');assert.throws(()=>prepareScheduleMaterializationV2(f.db,f.args,f.proof()),error=>error.reason==='publication_control_changed');f.db.exec('ROLLBACK');
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n,0);assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);
  f.mutate(()=>f.db.prepare('UPDATE campaign_queue_control_state SET version=? WHERE tenant=? AND campaign=?').run(Number.MAX_SAFE_INTEGER-1,'tenant','campaign'));assert.equal(f.step().step,'publish');
  assert.equal(f.db.prepare('SELECT version FROM campaign_queue_control_state WHERE tenant=? AND campaign=?').get('tenant','campaign').version,Number.MAX_SAFE_INTEGER);
 }finally{f.close();}
});

test('0018 publication profile rejects an unreviewed control marker trigger and restores only after rollback',async()=>{
 const f=await createPublish0018Fixture();try{assert.equal(supportsSchedulePublishSchemaV2(f.db),true);f.db.exec('BEGIN; CREATE TRIGGER unreviewed_control_observer AFTER UPDATE ON campaign_queue_control_state BEGIN SELECT 1; END');assert.equal(supportsSchedulePublishSchemaV2(f.db),false);f.db.exec('ROLLBACK');assert.equal(supportsSchedulePublishSchemaV2(f.db),true);}finally{f.close();}
});
