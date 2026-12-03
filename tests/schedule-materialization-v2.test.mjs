import assert from 'node:assert/strict';
import test from 'node:test';
import {createScheduleV2Fixture as fixture} from './helpers/schedule-materialization-v2-fixture.mjs';
import {auditCampaignQueueCounters} from '../server/campaign-queue-counters.mjs';
import {verifyMainCheckpointV2GatewayReadSet} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {applyScheduleMaterializationV2} from '../server/intake/schedule-materialization-v2.mjs';
test('V2 stages authenticated pages and publishes with scalar counters and a transient proof scope',()=>{
 const f=fixture();try{
  assert.equal(f.step().step,'initial');assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
  const result=f.step();assert.equal(result.step,'publish');assert.equal(result.queued,3);
  assert.equal(f.db.prepare("SELECT pending_ses FROM campaign_queue_quota WHERE scope='global'").get().pending_ses,3);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM posta_visible_jobs WHERE status='queued'").get().n,3);
  f.db.exec('BEGIN');assert.equal(auditCampaignQueueCounters(f.db),true);f.db.exec('ROLLBACK');
 }finally{f.close();}
});
test('dependency drift requires persisted revalidation before publication; epoch revocation keeps jobs private',()=>{
 for(const change of ['unrelated','epoch']) {
  const f=fixture();try{
   f.step();f.mutate(()=>change==='epoch'?f.db.exec('UPDATE intake_subscription_epochs SET current=0'):f.db.exec("INSERT INTO tenants VALUES('other','Other',0,'{}')"));
   assert.equal(f.step().step,'recertify');
   if(change==='epoch')assert.throws(()=>f.step());
   else {assert.equal(f.step().step,'revalidate');assert.equal(f.step().step,'publish');}
   assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,change==='epoch'?0:3);
  }finally{f.close();}
 }
});
test('forged decisions and cached certificate alone never create a publication marker',()=>{
 const f=fixture();try{
  f.step();assert.throws(()=>f.mutate(()=>applyScheduleMaterializationV2(f.db,{},{})));
  // The production gateway is deliberately poisoned after a failed mutation;
  // the assertion below only checks that the transaction left no visible work.
  assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);
 }finally{f.close();}
});

test('bootstrap/full audit refuses a publication scope that escaped its transaction',()=>{
 const f=fixture();try {
  f.mutate(()=>f.db.prepare('INSERT INTO campaign_schedule_publish_scope VALUES(1,?,?,?,?,?)').run(f.intent.id,'materialization','a'.repeat(64),'{}','11111111-1111-4111-8111-111111111111'));
  f.db.exec('BEGIN');assert.throws(()=>verifyMainCheckpointV2GatewayReadSet(f.gateway));f.db.exec('ROLLBACK');
  assert.equal(f.db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
 }finally{if(f.db.isTransaction)f.db.exec('ROLLBACK');f.close();}
});
