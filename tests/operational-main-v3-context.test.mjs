import {createMainV3Fixture as fixture,createMainV3Supervisor as supervisor,createMainV3Diagnostics as schedulerDiagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {CAMPAIGN_REVISION_COMPACT_SQL,CAMPAIGN_REVISION_VALIDATION_SQL} from '../server/campaign-revision-compact-schema.mjs';
import {backfillCampaignRevisionCompactOffline} from '../server/campaign-revision-compact-offline.mjs';
import { seedOperationalScheduleFixture } from './helpers/operational-schedule-seed.mjs';
import { CAMPAIGN_SCHEDULE_STAGING_SQL } from '../server/campaign-schedule-staging-schema.mjs';
import { CAMPAIGN_SCHEDULE_VALIDATION_SQL } from '../server/campaign-schedule-validation-schema.mjs';
import { CAMPAIGN_SCHEDULE_PUBLICATION_SQL } from '../server/campaign-schedule-publication-schema.mjs';
import { CAMPAIGN_QUEUE_COUNTERS_SQL,initializeCampaignQueueCounters } from '../server/campaign-queue-counters.mjs';
import { operationalScheduleStore,operationalScheduleOperations } from '../server/intake/operational-schedule-domain.mjs';
import { executeOperationalScheduleTick } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { providerDiagnosticBinding } from '../server/intake/provider-diagnostics-contract.mjs';
import { createProviderDiagnosticsChannelFixture,closeProviderDiagnosticsChannel } from '../server/intake/operational-provider-diagnostics-channel.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {chmodSync,closeSync,copyFileSync,mkdirSync,mkdtempSync,openSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {FRESHNESS_JOURNAL_SCHEMA} from '../server/intake/journal-schema.mjs';
import {computeMainCommitment} from '../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {materializeMainCheckpointMigration} from '../scripts/main-checkpoint-migration-materializer.mjs';
import {createOperationalV2AuthorityFixture,operationalV2AuthorityFixtureIdentity} from './helpers/operational-v2-authority-fixture.mjs';
import {mainCheckpointHistoricalFinalizationFixture} from './helpers/main-checkpoint-migration-fixture.mjs';
import {createOperationalV2DispatchChannelFixture,createOperationalV2DispatchClient} from '../server/intake/operational-v2-dispatch-client.mjs';
import {captureOperationalV2AuthorityRequest,buildOperationalV2AuthorityResponse} from '../server/intake/operational-v2-authority-protocol.mjs';
import {loadOperationalMainCoordinatorContextFixture,executeOperationalMainOperation,assertOperationalMainCoordinatorContext} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {runOperationalCoordinatorRecovery} from '../server/intake/operational-coordinator-recovery.mjs';
import {createOperationalSupervisorSessionFixture,closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const original={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.after(()=>{for(const [name,value]of Object.entries(original)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
const linux=process.platform==='linux';
test('V3 sealed lineage loads private gateway, commits consent and reopens after genesis without reinterpretation',{skip:!linux},async()=>{
 const f=await fixture();let context,session;
 try {
  const sourceBefore=readFileSync(f.sourcePath);
  context=await f.load();assert.equal(context.status().headPosition,'0');assert.deepEqual(Object.keys(context).sort(),['close','status']);
  session=supervisor(context);
  const result=await executeOperationalMainOperation(context,session,'consent-grant',{contact:'c',purpose:'marketing',actor:'actor',evidence:'synthetic evidence'});
  assert.equal(result.confirmed,true);context.close();context=await f.load();assert.equal(context.status().headPosition,'1');
  const db=new DatabaseSync(f.mainPath,{readOnly:true});assert.equal(db.prepare('SELECT count(*) n FROM intake_consent_audit').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,1);db.close();
  assert.equal(f.calls.filter(value=>value==='reserve').length,1);assert.equal(f.calls.filter(value=>value==='observeFinalization').length,2);assert.deepEqual(readFileSync(f.sourcePath),sourceBefore);
 }finally{if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
test('V3 historical finalization alone cannot admit context when live lineage is uncertain',{skip:!linux},async()=>{const f=await fixture({finalized:false});try{await assert.rejects(f.load());assert.deepEqual(f.calls,['observeHead','observeFinalization']);}finally{await f.close();}});
test('V3 pins sealed source and rejects replaced evidence before authority or after load',{skip:!linux},async()=>{
 const f=await fixture();let context;
 try{context=await f.load();chmodSync(join(f.migration,'rebuild-evidence.json'),0o644);assert.throws(()=>context.status());assert.equal(f.calls.filter(value=>value==='reserve').length,0);}finally{context?.close();await f.close();}
});
test('V3 source credentials and canonical lineage cannot be replaced by caller declarations',{skip:!linux},async()=>{
 for(const target of ['source-key','seal','rebuild']) {
  const f=await fixture();
  try {
   const path=target==='source-key'?join(f.credentialDirectory,'posta-intake-main-migration-source-key'):join(f.migration,target==='seal'?'seal.json':'rebuild-evidence.json');
   chmodSync(path,0o600);
   const value=readFileSync(path);
   if(target==='source-key')value[0]^=1;
   else{const parsed=JSON.parse(value);parsed[target==='seal'?'sealMac':'sourceRebuildRoot']='f'.repeat(64);value.fill(0);writeFileSync(path,JSON.stringify(parsed)+'\n');}
   if(target==='source-key')writeFileSync(path,value);
   chmodSync(path,target==='source-key'?0o400:0o444);
   await assert.rejects(f.load());assert.deepEqual(f.calls,[]);
  }finally{await f.close();}
 }
});
test('V2 anchor cannot reinterpret a migrated V3 snapshot as the historical main format',{skip:!linux},async()=>{
 const f=await fixture();
 try {
  const path=join(f.credentialDirectory,'posta-intake-main-anchor'),anchor=JSON.parse(readFileSync(path));
  anchor.protocol='POSTA_INTAKE_MAIN_ANCHOR_V2';anchor.mainPath=f.mainPath;delete anchor.checkpoint;
  const bytes=Buffer.from(JSON.stringify(anchor));chmodSync(path,0o600);writeFileSync(path,bytes);chmodSync(path,0o400);
  const pin=join(f.root,'anchor.sha256');chmodSync(pin,0o644);writeFileSync(pin,sha(bytes)+'\n');chmodSync(pin,0o444);
  await assert.rejects(f.load());assert.deepEqual(f.calls,[]);
 }finally{await f.close();}
});

test('V3 committed PREPARED can only reconcile the exact causal journal under recovery mode',{skip:!linux},async()=>{
 const f=await fixture({holdConfirmation:true});let context,session,recovery;
 try {
  context=await f.load();session=supervisor(context);
  await assert.rejects(executeOperationalMainOperation(context,session,'consent-grant',{contact:'c',purpose:'marketing',actor:'actor',evidence:'synthetic evidence'}));
  context=await f.load();assert.equal(context.status().recoveryRequired,true);
  await assert.rejects(executeOperationalMainOperation(context,session,'recovery-barrier',{}));
  await assert.rejects(executeOperationalMainOperation(context,session,'consent-grant',{contact:'c',purpose:'marketing',actor:'actor',evidence:'duplicate'}));
  recovery=supervisor(context,'recovery');f.releaseConfirm();
  assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);
  context=await f.load();assert.equal(context.status().recoveryRequired,false);assert.equal(context.status().headPosition,'1');
  assert.equal(f.calls.filter(value=>value==='reserve').length,1);assert.equal(f.calls.filter(value=>value==='observeFinalizationPrepared').length,1);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});assert.equal(db.prepare('SELECT count(*) n FROM intake_consent_audit').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,1);db.close();
 }finally{if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});
test('V3 refuses unrelated PREPARED lineage and cannot issue a normal mutation after uncertain confirmation',{skip:!linux},async()=>{
 const f=await fixture({holdConfirmation:true});let context,session;
 try {
  context=await f.load();session=supervisor(context);
  await assert.rejects(executeOperationalMainOperation(context,session,'consent-grant',{contact:'c',purpose:'marketing',actor:'actor',evidence:'synthetic'}));
  f.replacePrepared();await assert.rejects(f.load());assert.equal(f.calls.filter(value=>value==='reserve').length,1);
 }finally{if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});

for(const race of ['normal-session','another-prepared','concurrent-confirm'])
 test(`V3 recovery remains causal under ${race}`,{skip:!linux},async()=>{
  const f=await fixture({holdConfirmation:true});let context,session,recovery;
  try {
   context=await f.load();session=supervisor(context);
   await assert.rejects(executeOperationalMainOperation(context,session,'consent-grant',{contact:'c',purpose:'marketing',actor:'actor',evidence:'synthetic'}));
   context=await f.load();recovery=supervisor(context,race==='normal-session'?'normal':'recovery');
   if(race==='another-prepared')f.replacePrepared();
   if(race==='concurrent-confirm')f.confirmRemotely();
   const work=()=>executeOperationalMainOperation(context,recovery,'reconcile-committed',{});
   if(race==='concurrent-confirm')assert.equal((await work()).reconciled,true);
   else await assert.rejects(work());
   assert.equal(f.calls.filter(value=>value==='reserve').length,1);
   assert.equal(f.calls.filter(value=>value==='confirm').length,1);
  }finally{if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
 });

test('V3 automatic tick uses authenticated due/member pages, stage certificate and constant marker publication',{skip:!linux},async()=>{
 const f=await fixture({staging:true});let context,session,channel;
 try {
  context=await f.load();session=supervisor(context,'normal',true);
  const diagnostic=schedulerDiagnostics(context);channel=diagnostic.channel;const {config}=diagnostic;
  const first=await executeOperationalScheduleTick(context,session,channel,config);assert.equal(first.value.step,'initial');
  const read=new DatabaseSync(f.mainPath,{readOnly:true});
  try {
   assert.equal(read.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
   const second=await executeOperationalScheduleTick(context,session,channel,config);assert.equal(second.value.step,'publish');
   assert.equal(read.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,3);
   assert.equal(read.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses,3);
   assert.equal(read.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);
   assert.equal(read.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,2);
  }finally{read.close();}
  assert.equal(f.calls.filter(value=>value==='reserve').length,2);context.close();context=await f.load();assert.equal(context.status().headPosition,'2');
 }finally{if(channel)closeProviderDiagnosticsChannel(channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});


for (const phase of ['stage','publish']) test(`V3 scheduler ${phase} uncertain confirmation recovers the original commit without duplicate effects`,{skip:!linux},async()=>{
 const f=await fixture({staging:true});let context,session,recovery,channel;
 try {
  context=await f.load();session=supervisor(context,'normal',true);
  const diagnostic=schedulerDiagnostics(context);channel=diagnostic.channel;const {config}=diagnostic;
  if(phase==='publish')assert.equal((await executeOperationalScheduleTick(context,session,channel,config)).value.step,'initial');
  f.holdConfirm();
  await assert.rejects(executeOperationalScheduleTick(context,session,channel,config));
  const expected=phase==='stage'?1:2;
  context=await f.load();assert.equal(context.status().recoveryRequired,true);
  recovery=supervisor(context,'recovery');f.releaseConfirm();
  assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);
  context=await f.load();assert.equal(context.status().recoveryRequired,false);
  closeOperationalSupervisorSession(session);session=supervisor(context,'normal',true);
  assert.equal(f.calls.filter(value=>value==='reserve').length,expected);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});
  try {
   assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,3);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_validations').get().n,1);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,expected);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n,phase==='stage'?0:1);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,phase==='stage'?0:3);
   if(phase==='stage')assert.equal((await executeOperationalScheduleTick(context,session,channel,config)).value.step,'publish');
   else assert.equal((await executeOperationalScheduleTick(context,session,channel,config)).state,'preflight-blocked');
   assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,3);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n,1);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,2);
   assert.equal(f.calls.filter(value=>value==='reserve').length,2);
  }finally{db.close();}
 }finally{if(channel)closeProviderDiagnosticsChannel(channel);if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});

for(const uncertain of [false,true])test(`V3 compact initial validation and real tick publication${uncertain?' recover an uncertain pointer CAS':''}`,{skip:!linux},async()=>{
 const f=await fixture({staging:true,compact:true});let context,session,recovery,channel;
 try{
  context=await f.load();session=supervisor(context,'normal',true);
  const diagnostic=schedulerDiagnostics(context);channel=diagnostic.channel;const {config}=diagnostic;
  assert.equal((await executeOperationalScheduleTick(context,session,channel,config)).value.step,'compact-start');
  assert.equal((await executeOperationalScheduleTick(context,session,channel,config)).value.step,'compact-page');
  if(uncertain){
   f.holdConfirm();await assert.rejects(executeOperationalScheduleTick(context,session,channel,config));
   context=await f.load();recovery=supervisor(context,'recovery');f.releaseConfirm();
   assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);
   context=await f.load();closeOperationalSupervisorSession(session);session=supervisor(context,'normal',true);
  }else assert.equal((await executeOperationalScheduleTick(context,session,channel,config)).value.step,'compact-activate');
  assert.equal((await executeOperationalScheduleTick(context,session,channel,config)).value.step,'initial');
  assert.equal((await executeOperationalScheduleTick(context,session,channel,config)).value.step,'publish');
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_validations').get().n,1);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_validation_pages').get().n,2);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_validation_active').get().n,1);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,3);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,5);
   assert.equal(f.calls.filter(value=>value==='reserve').length,5);
  }finally{db.close();}
 }finally{if(channel)closeProviderDiagnosticsChannel(channel);if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});

test('V3 normal loader binds compiled 0010 to 0013 plan, then validates and publishes through supervised ticks',{skip:!linux},async()=>{
 const f=await fixture({staging:true,planned:true});let context,session,channel;
 try{
  const before=readFileSync(f.sourcePath),source=new DatabaseSync(f.sourcePath,{readOnly:true});
  assert.equal(source.prepare('SELECT max(id) id FROM schema_migrations').get().id,'0010');
  assert.equal(source.prepare("SELECT 1 FROM sqlite_schema WHERE name='campaign_revision_compact'").get(),undefined);source.close();
  context=await f.load();session=supervisor(context,'normal',true);
  const diagnostics=schedulerDiagnostics(context);channel=diagnostics.channel;
  for(let step=0;step<5;step++)await executeOperationalScheduleTick(context,session,channel,diagnostics.config);
  assert.equal(context.status().headPosition,'5');context.close();context=await f.load();
  assert.equal(context.status().headPosition,'5');assert.deepEqual(readFileSync(f.sourcePath),before);
  const db=new DatabaseSync(f.mainPath,{readOnly:true});
  assert.equal(db.prepare('SELECT max(id) id FROM schema_migrations').get().id,'0013');
  assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,3);
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_validation_active').get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_materializations').get().n,1);db.close();
  assert.equal(f.calls.filter(method=>method==='reserve').length,5);
 }finally{if(channel)closeProviderDiagnosticsChannel(channel);if(session)closeOperationalSupervisorSession(session);context?.close();await f.close();}
});
