import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CAMPAIGN_QUEUE_COUNTERS_SQL,initializeCampaignQueueCounters,auditCampaignQueueCounters,CAMPAIGN_QUEUE_QUOTA_SQL } from '../server/campaign-queue-counters.mjs';
import { seedOperationalScheduleFixture } from './helpers/operational-schedule-seed.mjs';
import { CAMPAIGN_SCHEDULE_STAGING_SQL } from '../server/campaign-schedule-staging-schema.mjs';
import { operationalScheduleOperations,operationalScheduleStore } from '../server/intake/operational-schedule-domain.mjs';
import { stageScheduleBatch,publishScheduleStage } from '../server/campaign-schedule-staging.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { createAsyncCommitExecutor } from '../server/intake/async-commit-executor.mjs';
import { prepareMainCheckpointV2Migration,openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway,beginMainCheckpointV2Mutation,finishMainCheckpointV2Mutation,
 pageMainCheckpointV2ReadSet,captureMainCheckpointV2ReadRoots,describeMainCheckpointV2ReadRoots } from '../server/intake/main-checkpoint-v2-gateway.mjs';

function fixture(contacts=2,withCounters=true) {
 const db=new DatabaseSync(':memory:'),now=Date.now()-180000;
 const seed=seedOperationalScheduleFixture(db,{now,contacts});db.exec(CAMPAIGN_SCHEDULE_STAGING_SQL);
 db.exec('PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');if(withCounters){db.exec(CAMPAIGN_QUEUE_COUNTERS_SQL);initializeCampaignQueueCounters(db);}db.exec('COMMIT');
 const intent=operationalScheduleOperations.createRealScheduleIntent(operationalScheduleStore(db),{tenant:'tenant',actor:'actor',campaign:seed.campaign,...seed.request,mode:'ses',now});
 const args={tenant:'tenant',intentId:intent.id,installationId:'installation',generationId:'generation',ownerEmail:'owner@example.invalid',now:Date.now(),ready:true,sendEnabled:true,providerMode:'ses',appUrl:'https://posta.example.invalid',sender:'owner@example.invalid',remaining:10000,expectedCursor:null,expectedCount:0};
 db.exec('BEGIN');return{db,args};
}
const quota=db=>db.prepare(CAMPAIGN_QUEUE_QUOTA_SQL).get().pending_ses;
function legacy(db,{id=null,campaign='legacy',contact='one',status='queued',mode='ses',token=contact}={}) {
 db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,'tenant',campaign,contact,'legacy@example.invalid',status,mode,'html','subject','sender','reply',token,null,null,'created');
}
test('counter follows legacy NULL IDs, modes, status changes, replacement and rollback',()=>{
 const {db}=fixture();try{
  legacy(db);legacy(db,{contact:'two'});assert.equal(quota(db),2);auditCampaignQueueCounters(db);
  db.exec("UPDATE jobs SET status='processing' WHERE contact='one'");assert.equal(quota(db),2);
  db.exec("UPDATE jobs SET status='accepted' WHERE contact='two'");assert.equal(quota(db),1);auditCampaignQueueCounters(db);
  db.exec("SAVEPOINT undo; UPDATE jobs SET mode='smtp' WHERE contact='one'");assert.equal(quota(db),0);auditCampaignQueueCounters(db);
  db.exec('ROLLBACK TO undo; RELEASE undo');assert.equal(quota(db),1);auditCampaignQueueCounters(db);
  db.exec("INSERT OR REPLACE INTO jobs SELECT 'replaced',tenant,campaign,contact,email,'queued',mode,html,subject,sender,reply_to,token,provider_id,error,created FROM jobs WHERE contact='one'");
  assert.equal(quota(db),1);auditCampaignQueueCounters(db);
  db.exec("DELETE FROM jobs WHERE contact='one'");assert.equal(quota(db),0);auditCampaignQueueCounters(db);
 }finally{db.close();}
});
test('bootstrap reconstructs existing published and legacy queues, including NUL group bytes',()=>{
 const {db,args}=fixture(2,false);try{
  stageScheduleBatch(db,args);publishScheduleStage(db,args);
  legacy(db,{campaign:'legacy\0suffix',contact:'a'});legacy(db,{campaign:'other',contact:'b',status:'accepted'});
  db.exec(CAMPAIGN_QUEUE_COUNTERS_SQL);initializeCampaignQueueCounters(db);
  assert.equal(quota(db),3);auditCampaignQueueCounters(db);
  db.exec('SAVEPOINT cancel');
  db.prepare('INSERT INTO campaign_schedule_audit VALUES(?,?,?,?,?,?,?)').run('cancel-id',args.intentId,'tenant','campaign','actor','cancel',new Date(args.now).toISOString());
  assert.equal(quota(db),1);auditCampaignQueueCounters(db);
  db.exec('ROLLBACK TO cancel; RELEASE cancel');assert.equal(quota(db),3);auditCampaignQueueCounters(db);
 }finally{db.close();}
});
test('counter roots and quota proofs commit with staging and reopen; rollback restores the previous receipt',()=>{
 const {db,args}=fixture();let gateway;
 try{
  const target={db,installationId:'i',storeId:'main',generationId:'new',epochId:'e',policyVersion:'p',integrityKey:Buffer.alloc(32,8),assertFence:()=>true,maxRows:10000,maxBytes:10000000,maxNodes:1000000};
  const source={...target,generationId:'old'},prepared=prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment:computeMainCommitment(source).commitment});
  gateway=openMainCheckpointV2Gateway({...target,expectedRoot:prepared.root});
  const receipt=captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:prepared.root});
  assert.ok(describeMainCheckpointV2ReadRoots(gateway,receipt).tables.some(row=>row.name==='campaign_queue_quota'));
  assert.throws(()=>describeMainCheckpointV2ReadRoots(gateway,{}));
  db.exec('SAVEPOINT undo');beginMainCheckpointV2Mutation(gateway,prepared.root);stageScheduleBatch(db,args);const staged=finishMainCheckpointV2Mutation(gateway);
  assert.throws(()=>describeMainCheckpointV2ReadRoots(gateway,receipt));
  const proof=pageMainCheckpointV2ReadSet(gateway,{expectedGlobalRoot:staged.commitment,indexId:'read_queue_intent_counts_v1',cells:[{type:'text',value:Buffer.from(args.intentId)}]});
  assert.equal(proof.complete,true);assert.equal(proof.cardinality,1);
  assert.equal(Buffer.from(proof.items[0].cells.find(cell=>cell.name==='fully_bound').value).toString(),'2');
  beginMainCheckpointV2Mutation(gateway,staged.commitment);publishScheduleStage(db,args);const published=finishMainCheckpointV2Mutation(gateway);
  assert.equal(quota(db),2);auditCampaignQueueCounters(db);
  const singleton=pageMainCheckpointV2ReadSet(gateway,{expectedGlobalRoot:published.commitment,indexId:'read_queue_quota_v1',cells:[{type:'text',value:Buffer.from('global')}]});
  assert.equal(singleton.cardinality,1);assert.equal(Buffer.from(singleton.items[0].cells.find(cell=>cell.name==='pending_ses').value).toString(),'2');
  closeMainCheckpointV2Gateway(gateway);gateway=openMainCheckpointV2Gateway({...target,expectedRoot:published.commitment});auditCampaignQueueCounters(db);
  db.exec('ROLLBACK TO undo; RELEASE undo');assert.equal(quota(db),0);
  closeMainCheckpointV2Gateway(gateway);gateway=openMainCheckpointV2Gateway({...target,expectedRoot:prepared.root});auditCampaignQueueCounters(db);
 }finally{closeMainCheckpointV2Gateway(gateway);db.close();}
});
test('staging remains uncounted until marker+header, then claims/completion and cancellation change exact quota',()=>{
 const {db,args}=fixture();try{
  stageScheduleBatch(db,args);assert.equal(quota(db),0);auditCampaignQueueCounters(db);
  const count=db.prepare('SELECT * FROM campaign_queue_intent_counts').get();
  assert.equal(count.total,2);assert.equal(count.matching_mode,2);assert.equal(count.fully_bound,2);assert.equal(count.staged,2);assert.equal(count.pending_ses,2);assert.equal(count.visible,0);
  db.exec('SAVEPOINT unpublished');db.prepare("UPDATE campaign_schedule_staging SET state='published' WHERE intent_id=?").run(args.intentId);
  assert.equal(quota(db),0);auditCampaignQueueCounters(db);db.exec('ROLLBACK TO unpublished; RELEASE unpublished');
  publishScheduleStage(db,args);assert.equal(quota(db),2);auditCampaignQueueCounters(db);
  db.exec("UPDATE jobs SET status='processing' WHERE contact='c'");assert.equal(quota(db),2);auditCampaignQueueCounters(db);
  // A provider attempt with uncertain outcome keeps the job processing; the
  // quota cannot be released merely because the send response was lost.
  db.exec("UPDATE jobs SET error='provider response uncertain' WHERE contact='c'");assert.equal(quota(db),2);
  db.exec("UPDATE jobs SET status='accepted' WHERE contact='c'");assert.equal(quota(db),1);auditCampaignQueueCounters(db);
  db.exec("UPDATE jobs SET status='suppressed' WHERE contact='c1'");assert.equal(quota(db),0);auditCampaignQueueCounters(db);
 }finally{db.close();}
});
test('cancel before publication, retries, and failed duplicate mutations leave counters stable',()=>{
 const {db,args}=fixture(1);try{
  const staged=stageScheduleBatch(db,args);assert.equal(staged.count,1);auditCampaignQueueCounters(db);
  assert.throws(()=>stageScheduleBatch(db,args));assert.equal(quota(db),0);auditCampaignQueueCounters(db);
  db.exec('COMMIT');
  operationalScheduleOperations.cancelRealScheduleIntent(operationalScheduleStore(db),{tenant:'tenant',actor:'actor',campaign:'campaign',id:args.intentId,now:args.now});
  db.exec('BEGIN');
  assert.throws(()=>publishScheduleStage(db,args));assert.equal(quota(db),0);auditCampaignQueueCounters(db);
 }finally{db.close();}
});
test('lost confirmation recovers the committed quota change without a second reservation or decrement',async()=>{
 const {db}=fixture();let gateway,executor,recovery;
 try{
  legacy(db,{id:'one',contact:'one'});legacy(db,{id:'two',contact:'two'});
  const target={db,installationId:'i',storeId:'main',generationId:'new',epochId:'e',policyVersion:'p',integrityKey:Buffer.alloc(32,8),assertFence:()=>true,maxRows:10000,maxBytes:10000000,maxNodes:1000000};
  const source={...target,generationId:'old'},prepared=prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment:computeMainCommitment(source).commitment});
  const genesis={position:'0',version:'0',commitment:'a'.repeat(64),snapshot:prepared.root};
  db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position,genesis.version,genesis.commitment,genesis.snapshot);
  gateway=openMainCheckpointV2Gateway({...target,expectedRoot:genesis.snapshot});db.exec('COMMIT');
  let reservations=0,confirmations=0;
  const remote={async reserve(){reservations++;return{transport:'RESPONSE_RECEIVED'};},async confirm(){confirmations++;throw new Error('fixture response lost');},async observe(){return{transport:'RESPONSE_RECEIVED',remoteState:'PREPARED'};}};
  executor=createAsyncCommitExecutor({...target,authority:remote,genesis,maxJournalEntries:100,resourceKind:'main',mainCheckpointV2:gateway});
  let domainError,entered=false;
  await assert.rejects(executor.run({db,phase:'replay-main'},view=>{entered=true;try{return view.prepare("UPDATE jobs SET status='suppressed' WHERE tenant=? AND email=? COLLATE NOCASE AND status='queued'").run('tenant','legacy@example.invalid');}catch(error){domainError=error;throw error;}}));
  assert.equal(entered,true);assert.equal(domainError,undefined);assert.equal(confirmations,1);
  assert.equal(quota(db),0);assert.equal(reservations,1);assert.equal(confirmations,1);executor.close();closeMainCheckpointV2Gateway(gateway);
  db.exec('BEGIN');const head=db.prepare('SELECT * FROM posta_freshness_head').get();gateway=openMainCheckpointV2Gateway({...target,expectedRoot:head.snapshot});auditCampaignQueueCounters(db);db.exec('COMMIT');
  let confirmed=false;
  remote.reserve=async()=>{throw new Error('must not reserve again');};remote.confirm=async()=>{confirmations++;confirmed=true;return{transport:'RESPONSE_RECEIVED'};};remote.observe=async()=>({transport:'RESPONSE_RECEIVED',remoteState:confirmed?'CONFIRMED':'PREPARED'});
  recovery=createAsyncCommitExecutor({...target,authority:remote,genesis,maxJournalEntries:100,resourceKind:'main',mainCheckpointV2:gateway});
  assert.equal((await recovery.reconcileCommitted()).reconciled,true);assert.equal(quota(db),0);assert.equal(confirmations,2);
  assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,1);
 }finally{recovery?.close();executor?.close();closeMainCheckpointV2Gateway(gateway);db.close();}
});
