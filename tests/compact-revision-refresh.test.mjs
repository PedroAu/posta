import test from 'node:test';
import assert from 'node:assert/strict';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
function visible(f){return f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n;}
function validate(f){assert.equal(f.step().step,'compact-start');assert.equal(f.step().step,'compact-page');assert.equal(f.step().step,'compact-activate');}
test('compact scheduler validates append-only pages and activates with CAS before staging/publication',()=>{
 const f=createScheduleV2Fixture(3,{compact:true});try{
  validate(f);assert.equal(visible(f),0);
  assert.equal(f.step().step,'initial');assert.equal(f.step().step,'publish');assert.equal(visible(f),3);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_revision_validation_active').get().n,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_revision_validation_pages').get().n,2);
  assert.equal(JSON.parse(f.db.prepare("SELECT data FROM entities WHERE id='campaign'").get().data).status,'queued');
 }finally{f.close();}
});
test('unrelated global drift appends a new validation and preserves the prior active pointer until final CAS',()=>{
 const f=createScheduleV2Fixture(2,{compact:true});try{
  validate(f);assert.equal(f.step().step,'initial');
  const original=f.db.prepare('SELECT validation_id FROM campaign_revision_validation_active').get().validation_id;
  f.mutate(()=>f.db.exec("INSERT INTO tenants VALUES('other','Other',0,'{}')"));
  assert.equal(f.step().step,'compact-start');assert.equal(f.step().step,'compact-page');
  assert.equal(f.db.prepare('SELECT validation_id FROM campaign_revision_validation_active').get().validation_id,original);
  assert.equal(visible(f),0);assert.equal(f.step().step,'compact-activate');
  assert.notEqual(f.db.prepare('SELECT validation_id FROM campaign_revision_validation_active').get().validation_id,original);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_revision_validations').get().n,2);
  assert.equal(f.step().step,'recertify');assert.equal(f.step().step,'revalidate');assert.equal(f.step().step,'publish');assert.equal(visible(f),2);
 }finally{f.close();}
});
test('root drift before validation activation starts a successor without rewriting completed evidence',()=>{
 const f=createScheduleV2Fixture(2,{compact:true});try{
  assert.equal(f.step().step,'compact-start');assert.equal(f.step().step,'compact-page');
  const before=f.db.prepare('SELECT * FROM campaign_revision_validation_pages ORDER BY validation_id,position').all();
  f.mutate(()=>f.db.exec("INSERT INTO tenants VALUES('other','Other',0,'{}')"));
  assert.equal(f.step().step,'compact-start');assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_revision_validation_active').get().n,0);
  assert.deepEqual(f.db.prepare('SELECT * FROM campaign_revision_validation_pages WHERE validation_id=? ORDER BY position').all(before[0].validation_id),before);
  assert.equal(f.step().step,'compact-page');assert.equal(f.step().step,'compact-activate');
 }finally{f.close();}
});
test('relevant contact change then restoration cannot reactivate the old immutable approval',()=>{
 const f=createScheduleV2Fixture(2,{compact:true});try{
  validate(f);f.mutate(()=>{f.db.exec("UPDATE contacts SET name='Changed' WHERE id='c'; UPDATE contacts SET name='Pessoa' WHERE id='c'");});
  assert.throws(()=>f.step(),error=>error.reason==='compact_approval_changed');assert.equal(visible(f),0);
 }finally{f.close();}
});
test('compact validation proves a short final page for129 members and excludes payload reads from the hot handler',()=>{
 const f=createScheduleV2Fixture(129,{compact:true});try{
  const readPayload=f.db.prepare('SELECT payload FROM campaign_revisions WHERE id=? AND tenant=? AND campaign=?');
  const {revision,tenant,campaign}=f.db.prepare('SELECT revision,tenant,campaign FROM campaign_schedule_intents WHERE id=?').get(f.intent.id);
  const revisionArgs=[revision,tenant,campaign];
  const payload=readPayload.get(...revisionArgs).payload;
  assert.equal(JSON.parse(payload).audience.eligible.length,129);
  // Spy on actual statements while retaining the real DB and gateway. Root and
  // schema metadata inspections remain allowed; direct legacy row reads do not.
  const original=f.db.prepare.bind(f.db),seen=[];
  f.db.prepare=(sql)=>{seen.push(sql);return original(sql);};
  assert.equal(f.step().step,'compact-start');assert.equal(f.step().validated,128);assert.equal(f.step().validated,129);assert.equal(f.step().step,'compact-activate');
  assert.equal(f.step().step,'initial');assert.equal(f.step().step,'batch');assert.equal(f.step().step,'publish');
  assert.equal(visible(f),129);
  const hot=seen.filter(sql=>/^\s*SELECT\b/i.test(sql)&&/\b(?:FROM|JOIN)\s+(?:(?:"main"|main)\s*\.\s*)?"?(campaign_revisions|entities)"?(?=[\s;),]|$)/i.test(sql));
  assert.deepEqual(hot,[]);
  assert.equal(f.db.prepare('SELECT position FROM campaign_revision_validation_active').get().position,2);
  assert.equal(readPayload.get(...revisionArgs).payload,payload);
 }finally{f.close();}
});
