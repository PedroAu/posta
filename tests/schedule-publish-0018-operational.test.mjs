import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {executeOperationalScheduleTick} from '../server/intake/operational-main-coordinator-context-engine.mjs';
import {runOperationalCoordinatorRecovery} from '../server/intake/operational-coordinator-recovery.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
import {rebuildInstalledMainCheckpointV2,closeMainCheckpointV2} from '../server/intake/main-checkpoint-v2.mjs';
import {openMainCheckpointV2Gateway,closeMainCheckpointV2Gateway,captureMainCheckpointV2ReadRoots} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {prepareScheduleMaterializationV2} from '../server/intake/schedule-materialization-v2.mjs';
import {supportsStageInitialSchemaV2} from '../server/intake/stage-initial-schema-v2.mjs';
import {supportsStageBatchWriteSchemaV2} from '../server/intake/stage-batch-write-schema-v2.mjs';
import {supportsSchedulePublishSchemaV2} from '../server/intake/schedule-publish-schema-v2.mjs';
import {supportsStageRevisionIdentitySchemaV2} from '../server/intake/stage-revision-identity-schema-v2.mjs';
const saved=Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME'].map(name=>[name,process.env[name]]));
test.after(()=>{for(const [name,value]of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
function checkpointImage(f,inspect){
 const db=new DatabaseSync(f.mainPath,{readOnly:true}),integrityKey=Buffer.alloc(32,19);
 const anchor=JSON.parse(readFileSync(join(f.credentialDirectory,'posta-intake-main-anchor')));
 const identity=Object.fromEntries(['installationId','storeId','generationId','epochId','policyVersion','maxRows','maxBytes'].map(key=>[key,anchor[key]]));
 try{
  db.exec('PRAGMA trusted_schema=OFF; BEGIN');
  const options={...identity,db,integrityKey,assertFence:()=>true};
  const head=db.prepare('SELECT position,snapshot FROM posta_freshness_head').get();
  const rebuilt=rebuildInstalledMainCheckpointV2(options);
  try{assert.equal(rebuilt.root,head.snapshot);}finally{closeMainCheckpointV2(rebuilt);}
  inspect?.(db,options,head,anchor);
 }finally{integrityKey.fill(0);db.close();}
}
function assertUnboundScheduleProfile(db,options,head,anchor,reason=/operational main coordinator context unavailable/){
 for(const supports of [supportsStageRevisionIdentitySchemaV2,supportsStageInitialSchemaV2,supportsStageBatchWriteSchemaV2,supportsSchedulePublishSchemaV2]){
  assert.equal(supports(db),false);
 }
 const intent=db.prepare('SELECT id FROM campaign_schedule_intents').get();
 const gateway=openMainCheckpointV2Gateway({...options,expectedRoot:head.snapshot});
 try{
  const receipt=captureMainCheckpointV2ReadRoots(gateway,{expectedGlobalRoot:head.snapshot});
  const args={tenant:'tenant',intentId:intent.id,installationId:anchor.installationId,generationId:anchor.generationId,
   ownerEmail:anchor.ownerEmail,now:Date.now(),ready:true,sendEnabled:true,providerMode:'ses',
   appUrl:'https://posta.example.invalid',sender:anchor.ownerEmail,remaining:10000};
  assert.throws(()=>prepareScheduleMaterializationV2(db,args,{gateway,receipt}),reason);
 }finally{closeMainCheckpointV2Gateway(gateway);}
}
for(const [profile,mode] of [['0018','normal'],['0018','lost-confirm'],['0018','revoked'],['0019','normal'],['0019','aba']])test(`${profile} publication ${mode} proves control before/after reserve and preserves exact marker lifecycle`,{skip:process.platform!=='linux'},async t=>{
 const receiptFixture=profile==='0019',multiPage=receiptFixture&&mode==='normal',contacts=multiPage?129:3;
 let changedControl=false;
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,revisionIdentity:true,revisionReceipts:receiptFixture,contacts,revisionRecoveryProbe(method,request){
  if(mode!=='aba'||method!=='reserve'||request.operationType!=='schedule-publish')return;
  const writer=new DatabaseSync(f.mainPath);
  try{
   // Return to the original status while changing the authenticated version.
   const capture=writer.prepare("SELECT sql FROM sqlite_schema WHERE name='posta_v2_capture_update_campaign_queue_control_state'").get().sql;
   writer.exec("PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE; DROP TRIGGER posta_v2_capture_update_campaign_queue_control_state");
   writer.exec("UPDATE campaign_queue_control_state SET status='paused',version=version+1; UPDATE campaign_queue_control_state SET status='draft',version=version+1");
   writer.exec(capture);
   writer.exec('COMMIT');
   changedControl=true;
  }finally{writer.close();}
 }});let context,session,diagnostics,recovery;const prepare=DatabaseSync.prototype.prepare,reads=[];let audits=0,closed=false;
 const reserves=()=>f.calls.filter(value=>value==='reserve').length;
 try{
  if(mode==='aba')checkpointImage(f,assertUnboundScheduleProfile);
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);
  let diagnosticsReads=0;
  diagnostics=createMainV3Diagnostics(context,(_sequence,diagnostic)=>{diagnosticsReads++;return diagnostic;});
  const tick=async expected=>{
   const start=performance.now(),priorReads=diagnosticsReads;
   try{
    const result=await executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
    assert.equal(diagnosticsReads-priorReads,receiptFixture?2:1);
    return result;
   }
   catch(error){
    if(multiPage){
     const db=new DatabaseSync(f.mainPath,{readOnly:true});
     try{
      const head=db.prepare('SELECT position,version FROM posta_freshness_head').get();
      const journal=db.prepare('SELECT position,operation_type FROM posta_freshness_log ORDER BY position').all();
      t.diagnostic(JSON.stringify({failedStep:expected,head,journal,authorityCalls:f.calls}));
     }finally{db.close();}
    }
    throw error;
   }finally{if(receiptFixture)t.diagnostic(`${expected}: ${Math.round(performance.now()-start)} ms`);}
  };
  for(const step of ['compact-start','compact-page',...(multiPage?['compact-page']:[]),'compact-activate'])assert.equal((await tick(step)).value.step,step);
  for(const [step,count] of [['initial',multiPage?128:contacts],...(multiPage?[['batch',contacts]]:[])]){
   assert.equal((await tick(step)).value.step,step);
   if(receiptFixture)checkpointImage(f,db=>{
    assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_staged_jobs').get().n,count);
    assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,0);
   });
  }
  const stagedReserves=reserves(),publishReserve=stagedReserves+1;
  const dbBefore=new DatabaseSync(f.mainPath,{readOnly:true});let old,headBefore;
  try{
   old=dbBefore.prepare('SELECT * FROM campaign_queue_control_state WHERE tenant=? AND campaign=?').get('tenant','campaign');
   headBefore=dbBefore.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').get();
  }finally{dbBefore.close();}
  DatabaseSync.prototype.prepare=function(sql){
   if(sql==='PRAGMA main.integrity_check(1)')audits++;
   assert.ok(!/\b(?:FROM|JOIN)\s+(?:main\.)?"?campaign_revisions"?\b/i.test(sql),'publication must not read historical payload');
   if(sql.includes('FROM main."campaign_queue_control_state" WHERE')){reads.push(reserves());if(mode==='revoked'&&!closed&&reserves()===publishReserve){closed=true;closeOperationalSupervisorSession(session);}}
   return prepare.call(this,sql);
  };
  if(mode==='normal')assert.equal((await tick('publish')).value.queued,contacts);else{if(mode==='lost-confirm')f.holdConfirm();await assert.rejects(tick('blocked publish'));}
  DatabaseSync.prototype.prepare=prepare;assert.equal(audits,0);assert.ok(reads.includes(stagedReserves));assert.ok(reads.includes(publishReserve));assert.equal(reserves(),publishReserve);
  if(mode!=='normal'){await assert.rejects(tick('blocked publish'));assert.equal(reserves(),publishReserve);}
  if(mode==='lost-confirm'){
   context=await f.load();assert.equal(context.status().recoveryRequired,true);recovery=createMainV3Supervisor(context,'recovery');f.releaseConfirm();assert.equal((await runOperationalCoordinatorRecovery(context,recovery)).reconciled,true);context=await f.load();assert.equal(context.status().recoveryRequired,false);
  }else if(mode==='normal'){context.close();context=await f.load();assert.equal(context.status().recoveryRequired,false);}
  if(multiPage)checkpointImage(f,db=>assert.equal(db.prepare('SELECT count(*) n FROM campaign_revision_receipts').get().n,0));
  const db=new DatabaseSync(f.mainPath,{readOnly:true});try{
   const published=['normal','lost-confirm'].includes(mode),row=db.prepare('SELECT * FROM campaign_queue_control_state WHERE tenant=? AND campaign=?').get('tenant','campaign');
   assert.equal(changedControl,mode==='aba');assert.equal(row.version,old.version+(published?1:mode==='aba'?2:0));assert.equal(row.status,published?'queued':'draft');
   for(const table of ['campaign_runtime_status','campaign_schedule_materializations'])assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n,published?1:0);
   assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);assert.equal(db.prepare('SELECT count(*) n FROM campaign_queue_control_operations').get().n,0);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_visible_jobs').get().n,published?contacts:0);assert.equal(db.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses,published?contacts:0);
   assert.equal(db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,published?publishReserve:stagedReserves);
   if(!published)assert.deepEqual(db.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').get(),headBefore);
  }finally{db.close();}
 }finally{DatabaseSync.prototype.prepare=prepare;if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);if(session)closeOperationalSupervisorSession(session);if(recovery)closeOperationalSupervisorSession(recovery);context?.close();await f.close();}
});

const extraReceiptTrigger='CREATE TRIGGER fixture_extra_receipt_trigger AFTER INSERT ON campaign_revision_receipts BEGIN SELECT 1; END';
const receiptOptions={staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,revisionIdentity:true,revisionReceipts:true};
function assertNoScheduleReservation(f){
 assert.equal(f.calls.includes('reserve'),false);
 checkpointImage(f,(db,_options,head)=>{
  assert.equal(head.position,'0');
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_staging').get().n,0);
 });
}

test('0019 receipt catalogue with extra trigger in sealed source refuses bootstrap before reservation',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({...receiptOptions,beforeSeal(db){db.exec(extraReceiptTrigger);}});
 try{
  checkpointImage(f,(db,options,head,anchor)=>{
   assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='fixture_extra_receipt_trigger'").get().n,1);
   assertUnboundScheduleProfile(db,options,head,anchor,/^Error: Gateway do checkpoint V2 indisponível\.$/);
  });
  await assert.rejects(()=>f.load(),/^Error: Main migration source unavailable\.$/);
  assertNoScheduleReservation(f);
 }finally{await f.close();}
});

test('0019 receipt catalogue with extra trigger after bootstrap refuses schedule preflight before reservation',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({...receiptOptions});
 let context,session,diagnostics;
 try{
  checkpointImage(f);
  context=await f.load();session=createMainV3Supervisor(context,'normal',true);diagnostics=createMainV3Diagnostics(context);
  const writer=new DatabaseSync(f.mainPath);
  try{writer.exec(extraReceiptTrigger);}finally{writer.close();}
  await assert.rejects(()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config),/^Error: external journal unavailable$/);
  const cleanup=new DatabaseSync(f.mainPath);
  try{cleanup.exec('DROP TRIGGER fixture_extra_receipt_trigger');}finally{cleanup.close();}
  assertNoScheduleReservation(f);
 }finally{
  if(diagnostics)closeProviderDiagnosticsChannel(diagnostics.channel);
  if(session)closeOperationalSupervisorSession(session);
  context?.close();await f.close();
 }
});

test('0019 rejects a stale or changed second diagnostic and concurrent plan drift before reservation',{skip:process.platform!=='linux'},async()=>{
 const f=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,revisionIdentity:true,revisionReceipts:true});
 let context;
 try{
  context=await f.load();
  const writer=new DatabaseSync(f.mainPath);
  try{
   const oldVersion=writer.prepare('SELECT version FROM posta_freshness_head').get().version;
   const setVersion=value=>writer.prepare('UPDATE posta_freshness_head SET version=?').run(value);
   const modes=[
    ['readiness',d=>({...d,ready:false,reason:'provider-not-ready'})],
    ['quota',d=>({...d,remaining:d.remaining-1})],
    ['fractional quota',d=>({...d,remaining:d.remaining+0.5})],
    ['configuration',d=>({...d,configuration:{...d.configuration,installationId:'different'}})],
    ['freshness',d=>({...d,checkedAt:'2000-01-01T00:00:00.000Z'})],
    ['session',(d,scope)=>{closeOperationalSupervisorSession(scope);return d;}],
    ['head',d=>{setVersion(String(BigInt(oldVersion)+1n));return d;},()=>setVersion(oldVersion)],
    ['catalogue',d=>{writer.exec('CREATE VIEW fixture_schedule_drift AS SELECT 1');return d;},()=>writer.exec('DROP VIEW fixture_schedule_drift')],
    ['catalogue ABA',d=>{
     writer.exec('BEGIN IMMEDIATE; CREATE VIEW fixture_schedule_drift AS SELECT 1; DROP VIEW fixture_schedule_drift; COMMIT');
     return d;
    }]
   ];
   for(const [name,change,restore] of modes){
    const session=createMainV3Supervisor(context,'normal',true);
    let diagnosticReads=0;
    const diagnostics=createMainV3Diagnostics(context,(sequence,diagnostic)=>{
     diagnosticReads++;
     return sequence===2?change(diagnostic,session):diagnostic;
    });
    try{
     await assert.rejects(()=>executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config),undefined,name);
     assert.equal(diagnosticReads,2,name);
     assert.equal(f.calls.includes('reserve'),false,name);
     assert.equal(writer.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,0,name);
    }finally{
     restore?.();
     closeProviderDiagnosticsChannel(diagnostics.channel);
     closeOperationalSupervisorSession(session);
    }
   }
  }finally{writer.close();}
  checkpointImage(f,(db,_options,head)=>{
   assert.equal(head.position,'0');
   assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,0);
  });
 }finally{context?.close();await f.close();}
});
