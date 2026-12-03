import test from 'node:test';
import assert from 'node:assert/strict';
import {createScheduleV2Fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {assertCompactWriteSchemaV2} from '../server/intake/compact-write-schema-v2.mjs';
test('compact coverage accepts its exact reviewed schema and rejects an additional ordinary trigger or index',()=>{
 const f=createScheduleV2Fixture(1,{compact:true}),db=f.db;
 try{
  assert.equal(assertCompactWriteSchemaV2(db),true);
  db.exec('SAVEPOINT example; CREATE TRIGGER extra_compact AFTER INSERT ON campaign_revision_validations BEGIN SELECT 1; END');
  assert.throws(()=>assertCompactWriteSchemaV2(db));db.exec('ROLLBACK TO example; RELEASE example');
  assert.equal(assertCompactWriteSchemaV2(db),true);
  db.exec('CREATE UNIQUE INDEX extra_compact_unique ON campaign_revision_validations(tenant,revision)');
  assert.throws(()=>assertCompactWriteSchemaV2(db));
 }finally{f.close();}
});
