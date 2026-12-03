import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {seedOperationalScheduleFixture} from './helpers/operational-schedule-seed.mjs';
import {CAMPAIGN_REVISION_COMPACT_SQL,CAMPAIGN_REVISION_VALIDATION_SQL} from '../server/campaign-revision-compact-schema.mjs';
import {backfillCampaignRevisionCompactOffline} from '../server/campaign-revision-compact-offline.mjs';
test('offline compact copy preparation preserves history, records no fabricated root and retries by exact content',()=>{
 const db=new DatabaseSync(':memory:');try{
  const now=Date.now();seedOperationalScheduleFixture(db,{now,contacts:3});
  const original=db.prepare('SELECT * FROM campaign_revisions').all();db.exec(CAMPAIGN_REVISION_COMPACT_SQL+CAMPAIGN_REVISION_VALIDATION_SQL+'; BEGIN');
  const first=backfillCampaignRevisionCompactOffline(db,{now});assert.equal(first.created,1);assert.equal(first.authorityVerified,false);assert.equal(first.activationPermitted,false);
  assert.equal(backfillCampaignRevisionCompactOffline(db,{now}).unchanged,1);db.exec('COMMIT');
  const row=db.prepare('SELECT * FROM campaign_revision_compact').get();assert.equal(row.source_global_root,null);assert.equal(row.dependency_roots,null);
  assert.deepEqual(db.prepare('SELECT * FROM campaign_revisions').all(),original);
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_validation_active').get().n,0);
  assert.equal(db.prepare('SELECT campaign_status FROM campaign_revision_compact_state').get().campaign_status,'draft');
 }finally{db.close();}
});
test('offline backfill remains transactional and does not infer approval for invalidated revisions',()=>{
 const db=new DatabaseSync(':memory:');try{
  const now=Date.now();seedOperationalScheduleFixture(db,{now,contacts:1});db.exec(CAMPAIGN_REVISION_COMPACT_SQL+CAMPAIGN_REVISION_VALIDATION_SQL+'; BEGIN');
  backfillCampaignRevisionCompactOffline(db,{now});db.exec('ROLLBACK');assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_compact').get().n,0);
  db.exec("UPDATE contacts SET name='Changed'; BEGIN");assert.equal(backfillCampaignRevisionCompactOffline(db,{now}).candidates,0);db.exec('COMMIT');
 }finally{db.close();}
});
