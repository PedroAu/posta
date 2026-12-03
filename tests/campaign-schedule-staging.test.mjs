import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { seedOperationalScheduleFixture } from './helpers/operational-schedule-seed.mjs';
import { CAMPAIGN_SCHEDULE_STAGING_SQL } from '../server/campaign-schedule-staging-schema.mjs';
import { operationalScheduleOperations, operationalScheduleStore } from '../server/intake/operational-schedule-domain.mjs';
import { stageScheduleBatch,publishScheduleStage,inspectScheduleStage,SCHEDULE_BATCH_SIZE,scheduleStepAuthorityId } from '../server/campaign-schedule-staging.mjs';
import { claimPublishedJob } from '../server/published-job-visibility.mjs';
function atomic(db,fn){db.exec('BEGIN IMMEDIATE');try{const value=fn();db.exec('COMMIT');return value;}catch(error){db.exec('ROLLBACK');throw error;}}
function fixture(count=129){
 const db=new DatabaseSync(':memory:'); const now=Date.now();
 const seed=seedOperationalScheduleFixture(db,{now,contacts:count});db.exec(CAMPAIGN_SCHEDULE_STAGING_SQL);
 const store=operationalScheduleStore(db);
 const intent=operationalScheduleOperations.createRealScheduleIntent(store,{tenant:'tenant',actor:'actor',campaign:seed.campaign,...seed.request,now});
 const args={tenant:'tenant',intentId:intent.id,installationId:'installation',generationId:'generation',ownerEmail:'owner@example.invalid',now:Date.parse(seed.request.dueAt)+1,ready:true,sendEnabled:true,providerMode:'ses',appUrl:'https://posta.example.invalid',sender:'owner@example.invalid',remaining:10000,expectedCursor:null,expectedCount:0};
 return {db,args,intent};
}
test('staging commits bounded invisible batches and publishes through one marker without changing row status',()=>{
 const {db,args}=fixture();try{
  const one=atomic(db,()=>stageScheduleBatch(db,args));assert.equal(one.count,SCHEDULE_BATCH_SIZE);
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,SCHEDULE_BATCH_SIZE);
  assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
  const job=db.prepare('SELECT id FROM jobs LIMIT 1').get().id;
  assert.equal(claimPublishedJob(db,'tenant',job).changes,0);
  assert.throws(()=>db.prepare("UPDATE jobs SET status='processing' WHERE id=?").run(job),/publicada/);
  assert.throws(()=>atomic(db,()=>publishScheduleStage(db,args)),/indisponível/);
  const next={...args,expectedCount:one.count,expectedCursor:one.cursor};
  const two=atomic(db,()=>stageScheduleBatch(db,next));assert.equal(two.count,129);
  assert.notEqual(scheduleStepAuthorityId(two.materializationId,'stage',null),scheduleStepAuthorityId(two.materializationId,'stage',one.cursor));
  const result=atomic(db,()=>publishScheduleStage(db,args));assert.equal(result.queued,129);
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE status='staged'").get().n,129);
  assert.equal(db.prepare("SELECT count(*) n FROM posta_visible_jobs WHERE status='queued'").get().n,129);
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n,1);
  assert.equal(claimPublishedJob(db,'tenant',job).changes,1);
  assert.throws(()=>atomic(db,()=>publishScheduleStage(db,args)),/indisponível/);
 }finally{db.close();}
});
test('cancel and consent invalidation between batches prevent publication and preserve staged history',()=>{
 for(const action of ['cancel','consent']){
  const {db,args,intent}=fixture(1);try{
   const first=atomic(db,()=>stageScheduleBatch(db,args));assert.equal(first.count,1);
   if(action==='cancel') operationalScheduleOperations.cancelRealScheduleIntent(operationalScheduleStore(db),{tenant:'tenant',actor:'actor',campaign:'campaign',id:intent.id,now:args.now+1});
   else db.exec("UPDATE intake_subscription_epochs SET current=0");
   assert.throws(()=>atomic(db,()=>publishScheduleStage(db,args)),/indisponível/);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
   assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,1);
   assert.equal(inspectScheduleStage(db,args).state,'building');
  }finally{db.close();}
 }
});
test('failed batch rolls back jobs, bindings and progress while stale cursor never repeats a recipient',()=>{
 const {db,args}=fixture();try{
  const first=atomic(db,()=>stageScheduleBatch(db,args));
  assert.throws(()=>atomic(db,()=>stageScheduleBatch(db,args)),/indisponível/);
  db.exec("CREATE TRIGGER staged_failure BEFORE INSERT ON jobs WHEN NEW.contact='c99' BEGIN SELECT RAISE(ABORT,'injected'); END");
  const next={...args,expectedCount:first.count,expectedCursor:first.cursor};
  assert.throws(()=>atomic(db,()=>stageScheduleBatch(db,next)),/injected/);
  assert.equal(inspectScheduleStage(db,args).count,128);
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,128);
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_staged_jobs').get().n,128);
 }finally{db.close();}
});
