import test from 'node:test';
import assert from 'node:assert/strict';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {computeMainCheckpointV2Gateway,captureMainCheckpointV2ReadRoots,withMainReadBatch} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {COMPACT_REVISION_WRITE_SQL,compactRevisionExpectedChanges,assertCompactCapturedChangesV2} from '../server/intake/compact-revision-validation.mjs';

function inspect(f){
 f.db.exec('BEGIN');
 try {
  const root=computeMainCheckpointV2Gateway(f.gateway).commitment;
  const receipt=captureMainCheckpointV2ReadRoots(f.gateway,{expectedGlobalRoot:root});
  return withMainReadBatch(f.gateway,receipt,{kind:'schedule-materialization',args:f.args,assertFence:()=>true});
 }finally{f.db.exec('ROLLBACK');}
}

test('compact start proves absence of its exact deterministic header before admitting writes',()=>{
 const f=createScheduleV2Fixture(2,{compact:true});
 try {
  const current=inspect(f),v=current.compactValidation,intent=current.intent;
  assert.equal(current.action,'compact-start');
  // A legitimate append-only header can exist before a pointer references it.
  // Publish through the real capture/gateway, leaving the tip unchanged.
  f.mutate(()=>f.db.prepare(COMPACT_REVISION_WRITE_SQL.header).run(v.nextId,intent.revision,intent.tenant,intent.campaign,v.compact.projection_sha256,current.roots,v.memberRoot,v.schemaHash,v.projection.eligibleCount,null,new Date(f.args.now).toISOString()));
  assert.throws(()=>inspect(f),error=>error.reason==='compact_write_conflict');
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_revision_validation_tip').get().n,0);
 }finally{f.close();}
});

test('compact page proves the next position absent even when the current tip has not advanced',()=>{
 const f=createScheduleV2Fixture(2,{compact:true});
 try {
  assert.equal(f.step().step,'compact-start');
  const current=inspect(f),v=current.compactValidation;
  assert.equal(current.action,'compact-page');
  f.mutate(()=>f.db.prepare(COMPACT_REVISION_WRITE_SQL.page).run(v.header.id,1,2,null,1,new Date(f.args.now).toISOString()));
  assert.throws(()=>inspect(f),error=>error.reason==='compact_write_conflict');
  assert.equal(f.db.prepare('SELECT position FROM campaign_revision_validation_tip').get().position,0);
 }finally{f.close();}
});

test('compact readset permits ordinary start, page, CAS and publication with no duplicate history',()=>{
 const f=createScheduleV2Fixture(2,{compact:true});
 try {
  assert.deepEqual(Array.from({length:5},()=>f.step().step),['compact-start','compact-page','compact-activate','initial','publish']);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_revision_validations').get().n,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_revision_validation_pages').get().n,2);
  assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,2);
 }finally{f.close();}
});

test('the closed delta contract distinguishes sequence, table, image and count without reading a capture ledger',()=>{
 const f=createScheduleV2Fixture(2,{compact:true});
 try{
  const expected=compactRevisionExpectedChanges(inspect(f),new Date(f.args.now).toISOString());
  assert.equal(assertCompactCapturedChangesV2(expected,expected),true);
  assert.throws(()=>assertCompactCapturedChangesV2(expected.slice(1),expected));
  assert.throws(()=>assertCompactCapturedChangesV2([...expected].reverse(),expected));
  assert.throws(()=>assertCompactCapturedChangesV2(expected.map((row,index)=>index?row:{...row,table:'jobs'}),expected));
  assert.throws(()=>assertCompactCapturedChangesV2(expected.map((row,index)=>index?row:{...row,kind:'delete'}),expected));
  assert.throws(()=>assertCompactCapturedChangesV2(expected.map((row,index)=>index?row:{...row,row:Buffer.from('different')}),expected));
 }finally{f.close();}
});
