import {approveCampaignRevision, createCampaignRevision} from '../../server/campaign-approvals.mjs';
import {seedScheduleControlProbes} from './schedule-benchmark-probes.mjs';
import {CAMPAIGN_QUEUE_CONTROLS_SQL} from '../../server/campaign-queue-controls-schema.mjs';
import {CAMPAIGN_RUNTIME_STATUS_SCHEMA_SQL} from '../../server/campaign-runtime-status-schema.mjs';
import {AUTH_SESSION_SCHEMA_SQL,AUTH_FINGERPRINT_SCHEMA_SQL} from '../../server/auth-session-schema.mjs';
import {hashPasswordCredential} from '../../server/password-credential.mjs';
import {CAMPAIGN_REVISION_COMPACT_SQL,CAMPAIGN_REVISION_VALIDATION_SQL} from '../../server/campaign-revision-compact-schema.mjs';
import {backfillCampaignRevisionCompactOffline} from '../../server/campaign-revision-compact-offline.mjs';
import {loadMigrations} from '../../server/migrations/runner.mjs';
import fixtureRevisionReceiptMigration from '../../server/migrations/fixtures/0019-campaign-revision-receipts.mjs';
import {describeMainCheckpointV2MigrationPlan,applyMainCheckpointV2MigrationPlan} from '../../server/intake/main-checkpoint-v2-migration-plan.mjs';
import { seedOperationalScheduleFixture,populateOperationalScheduleFixture } from './operational-schedule-seed.mjs';
import { CAMPAIGN_SCHEDULE_STAGING_SQL } from '../../server/campaign-schedule-staging-schema.mjs';
import { CAMPAIGN_SCHEDULE_VALIDATION_SQL } from '../../server/campaign-schedule-validation-schema.mjs';
import { CAMPAIGN_SCHEDULE_PUBLICATION_SQL } from '../../server/campaign-schedule-publication-schema.mjs';
import { CAMPAIGN_QUEUE_COUNTERS_SQL,initializeCampaignQueueCounters } from '../../server/campaign-queue-counters.mjs';
import { operationalScheduleStore,operationalScheduleOperations } from '../../server/intake/operational-schedule-domain.mjs';
import { executeOperationalScheduleTick } from '../../server/intake/operational-main-coordinator-context-engine.mjs';
import { providerDiagnosticBinding } from '../../server/intake/provider-diagnostics-contract.mjs';
import { createProviderDiagnosticsChannelFixture,closeProviderDiagnosticsChannel } from '../../server/intake/operational-provider-diagnostics-channel.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmodSync,closeSync,copyFileSync,mkdirSync,mkdtempSync,openSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {FRESHNESS_JOURNAL_SCHEMA} from '../../server/intake/journal-schema.mjs';
import {computeMainCommitment} from '../../server/intake/main-checkpoint.mjs';
import {prepareMainCheckpointV2Migration} from '../../server/intake/main-checkpoint-v2-gateway.mjs';
import {materializeMainCheckpointMigration} from '../../scripts/main-checkpoint-migration-materializer.mjs';
import {createOperationalV2AuthorityFixture,operationalV2AuthorityFixtureIdentity} from './operational-v2-authority-fixture.mjs';
import {mainCheckpointHistoricalFinalizationFixture} from './main-checkpoint-migration-fixture.mjs';
import {createOperationalV2DispatchChannelFixture,createOperationalV2DispatchClient} from '../../server/intake/operational-v2-dispatch-client.mjs';
import {captureOperationalV2AuthorityRequest,buildOperationalV2AuthorityResponse} from '../../server/intake/operational-v2-authority-protocol.mjs';
import {loadOperationalMainCoordinatorContextFixture,executeOperationalMainOperation,assertOperationalMainCoordinatorContext} from '../../server/intake/operational-main-coordinator-context-engine.mjs';
import {runOperationalCoordinatorRecovery} from '../../server/intake/operational-coordinator-recovery.mjs';
import {createOperationalSupervisorSessionFixture,closeOperationalSupervisorSession} from '../../server/intake/operational-supervisor-scope.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export function addApprovedRevisionToMainFixture(db, campaign, now, blockText) {
  const created = new Date(now).toISOString();
  const {data} = db.prepare("SELECT data FROM entities WHERE tenant='tenant' AND id='campaign'").get();
  const content = JSON.parse(data);
  if (blockText) content.blocks[0].content = blockText;
  db.prepare('INSERT INTO entities VALUES(?,?,?,?,?)').run(campaign, 'tenant', 'campaigns', JSON.stringify(content), created);
  const args = {
    tenant: 'tenant', actor: 'actor', campaign, now, purpose: 'Cursos',
    windowStart: created, windowEnd: new Date(now + 60_000).toISOString(),
  };
  db.exec('COMMIT');
  const store = operationalScheduleStore(db);
  try {
    const {id} = createCampaignRevision(store, args);
    approveCampaignRevision(store, {...args, revision: id});
    return id;
  } finally {
    db.exec('BEGIN');
  }
}

export async function createMainV3Fixture({finalized=true,holdConfirmation=false,staging=false,compact=false,contacts=3,planned=false,auth=false,beforeObserveHead,sessionView=false,runtimeStatus=false,scheduleOperationId,reviewedBatchSchema=false,queueControls=false,queueLocal=false,probeCampaigns=false,revisionIdentity=false,revisionReceipts=false,benchmarkAudience=0,beforeSeal,revisionRecoveryProbe}={}) {
 if(reviewedBatchSchema&&(!runtimeStatus||auth||planned))throw new Error('reviewed batch requires complete 0016 fixture');
 if(revisionIdentity&&(!reviewedBatchSchema||!queueControls))throw new Error('revision identity requires complete 0018 fixture');
 if(revisionReceipts&&(!revisionIdentity||sessionView))throw new Error('revision receipts require complete 0018 fixture');
 if(probeCampaigns&&!queueControls)throw new Error('Control probes require schema0017.');
 if(runtimeStatus&&(!staging||!compact||planned))throw new Error('runtime fixture requires matching compact source/target');
 if(auth){if(planned)throw new Error('auth fixture requires separately initialized schema');staging=true;}
 const root=realpathSync(mkdtempSync(join(tmpdir(),'posta-main-v3-'))),migration=join(root,'migration'),credentialDirectory=join(root,'credentials');
 mkdirSync(migration,{mode:0o700});mkdirSync(credentialDirectory,{mode:0o700});chmodSync(root,0o700);
 const sourcePath=join(migration,'source.sqlite'),mainPath=join(root,'main.sqlite'),pinPath=join(root,'anchor.sha256');
 const sourceKey=Buffer.alloc(32,17),targetKey=Buffer.alloc(32,19),identity=operationalV2AuthorityFixtureIdentity;
 const options=(db,next)=>({db,installationId:identity.installationId,storeId:'main',generationId:next?identity.generationId:'generation-old',epochId:next?identity.epochId:'epoch-old',policyVersion:'policy-v2',integrityKey:next?targetKey:sourceKey,maxRows:10000,maxBytes:10000000,assertFence:()=>true});
 let db=new DatabaseSync(sourcePath),migrationPlanBytes;
 if(staging) {
  db.exec('PRAGMA recursive_triggers=ON');const now=Date.now()-180000;
  let seed;
  if(planned){
   db.exec('BEGIN; CREATE TABLE schema_migrations(id TEXT PRIMARY KEY,name TEXT NOT NULL,checksum TEXT NOT NULL,applied_at TEXT NOT NULL,reversible INTEGER NOT NULL CHECK(reversible IN (0,1)),description TEXT NOT NULL)');
   for(const m of (await loadMigrations()).filter(m=>m.id<='0010')){m.up(db);db.prepare('INSERT INTO schema_migrations VALUES(?,?,?,?,?,?)').run(m.id,m.name,m.checksum,new Date(now).toISOString(),m.reversible?1:0,m.description);}
   db.exec('COMMIT');seed=populateOperationalScheduleFixture(db,{now,contacts});
   db.exec(FRESHNESS_JOURNAL_SCHEMA.head+';'+FRESHNESS_JOURNAL_SCHEMA.log);
   migrationPlanBytes=Buffer.from(JSON.stringify(describeMainCheckpointV2MigrationPlan({sourceSchemaVersion:'0010',now}))+'\n');
  }else if(reviewedBatchSchema){
   db.exec('BEGIN');
   for(const m of (await loadMigrations()).filter(m=>m.id<=(revisionIdentity?'0018':'0016'))){m.up(db);m.validateSchema(db);}
   if(revisionReceipts)fixtureRevisionReceiptMigration.up(db);
   db.exec('COMMIT');
   seed=populateOperationalScheduleFixture(db,{now,contacts});
   db.exec(FRESHNESS_JOURNAL_SCHEMA.head+';'+FRESHNESS_JOURNAL_SCHEMA.log+'; BEGIN');backfillCampaignRevisionCompactOffline(db,{now});db.exec('COMMIT');
  }else{
   seed=seedOperationalScheduleFixture(db,{now,contacts});
  db.exec(CAMPAIGN_SCHEDULE_STAGING_SQL+CAMPAIGN_QUEUE_COUNTERS_SQL+CAMPAIGN_SCHEDULE_VALIDATION_SQL+CAMPAIGN_SCHEDULE_PUBLICATION_SQL);
  db.exec('BEGIN');initializeCampaignQueueCounters(db);db.exec('COMMIT');
  if(compact){db.exec(CAMPAIGN_REVISION_COMPACT_SQL+CAMPAIGN_REVISION_VALIDATION_SQL+'; BEGIN');backfillCampaignRevisionCompactOffline(db,{now});db.exec('COMMIT');}
  }
  if(runtimeStatus&&!reviewedBatchSchema)db.exec(CAMPAIGN_RUNTIME_STATUS_SCHEMA_SQL);
  const seededIntent=operationalScheduleOperations.createRealScheduleIntent(operationalScheduleStore(db),{tenant:'tenant',actor:'actor',campaign:seed.campaign,...seed.request,now});
  if(scheduleOperationId)operationalScheduleOperations.closeScheduleOperation(operationalScheduleStore(db),{tenant:'tenant',actor:'actor',campaign:seed.campaign,operationId:scheduleOperationId,payload:{action:'cancel',intentId:seededIntent.id}});
  db.exec('BEGIN');
 } else db.exec(`CREATE TABLE users(id TEXT,tenant TEXT); CREATE TABLE jobs(id TEXT); CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT); CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER); CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT); CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id)); CREATE UNIQUE INDEX current_purpose ON intake_subscription_epochs(tenant,contact,purpose_id) WHERE current=1; CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT); INSERT INTO users VALUES('actor','tenant'); INSERT INTO contacts VALUES('c','tenant','person@example.invalid','subscribed',1); ${FRESHNESS_JOURNAL_SCHEMA.head}; ${FRESHNESS_JOURNAL_SCHEMA.log}; BEGIN`);
 if(queueControls){if(!runtimeStatus||planned)throw new Error('queue fixture requires runtime schema');if(!revisionIdentity)db.exec(CAMPAIGN_QUEUE_CONTROLS_SQL);
  if(probeCampaigns)seedScheduleControlProbes(db);
  if(queueLocal)db.prepare("UPDATE entities SET data=json_set(data,'$.status','paused','$.sendMode','local') WHERE tenant='tenant' AND id='campaign'").run();
  if(benchmarkAudience){const row=db.prepare("SELECT data FROM entities WHERE tenant='tenant' AND id='campaign'").get();const data=JSON.parse(row.data);data.audienceEmails=Array.from({length:benchmarkAudience},(_,i)=>`person${i}@example.invalid`);db.prepare("UPDATE entities SET data=? WHERE tenant='tenant' AND id='campaign'").run(JSON.stringify(data));}
 }
 if(auth){db.exec(AUTH_SESSION_SCHEMA_SQL+AUTH_FINGERPRINT_SCHEMA_SQL);db.prepare('UPDATE users SET password=? WHERE id=?').run(hashPasswordCredential('senha-sintetica-de-teste'),'actor');}
 if(sessionView){
  if(!staging||auth||planned)throw new Error('partial session catalogue fixture unavailable');
  db.exec('ALTER TABLE sessions RENAME TO session_storage; CREATE VIEW sessions AS SELECT token,user,expires FROM session_storage');
 }
 if(beforeSeal)beforeSeal(db);
 const oldHead={position:'0',version:'41',commitment:'a'.repeat(64),snapshot:computeMainCommitment(options(db,false)).commitment};
 db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(...Object.values(oldHead));db.exec('COMMIT');db.close();
 copyFileSync(sourcePath,mainPath);db=new DatabaseSync(mainPath);db.exec('BEGIN');
 if(planned)applyMainCheckpointV2MigrationPlan(db,JSON.parse(migrationPlanBytes),{assertFence:()=>true});
 const built=prepareMainCheckpointV2Migration({source:options(db,false),target:options(db,true),expectedSourceCommitment:planned?computeMainCommitment(options(db,false)).commitment:oldHead.snapshot});
 process.env.NODE_ENV='production';process.env.AWS_LAMBDA_FUNCTION_NAME='main-v3-fixture';
 const authority=await createOperationalV2AuthorityFixture({genesisIntegrityKey:targetKey,handoverOverrides:{oldHead,newGenesis:{position:'0',version:'42',commitment:'0'.repeat(64),snapshot:built.root}}});
 process.env.NODE_ENV='test';process.env.POSTA_TEST_SLICE='1';delete process.env.AWS_LAMBDA_FUNCTION_NAME;
 const genesis=authority.verifiedHandover.payload.newGenesis;
 db.exec('DELETE FROM posta_freshness_head');db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(...Object.values(genesis));db.exec('COMMIT');db.close();
 chmodSync(sourcePath,0o444);chmodSync(mainPath,0o444);
 const sourceFd=openSync(sourcePath,'r'),targetFd=openSync(mainPath,'r');
 let material;
 try {material=await materializeMainCheckpointMigration({source:options(null,false),target:options(null,true),sourceFd,targetFd,sourceGenesis:oldHead,maxJournalEntries:1000,migrationPlanBytes,targetAnchor:{installationId:identity.installationId,tenantId:'tenant',storeId:'main',generationId:identity.generationId,epochId:identity.epochId,policyVersion:'policy-v2',mainPath:'/var/lib/posta-intake-coordinator/main.sqlite',maxRows:10000,maxBytes:10000000,maxJournalEntries:1000,ownerEmail:'owner@example.invalid',...(auth?{authFingerprintKeyId:'fixture-auth-v1',authFingerprintKeySha256:sha(Buffer.alloc(32,23))}:{})},verifiedHandover:authority.verifiedHandover,finalizationBytes:mainCheckpointHistoricalFinalizationFixture(authority.verifiedHandover)});}
 finally{closeSync(sourceFd);closeSync(targetFd);}
 for(const [name,bytes]of Object.entries(material.materials)){if(name!=='anchor.json')writeFileSync(join(migration,name),bytes,{mode:0o444});}
 const anchor=material.materials['anchor.json'];
 writeFileSync(join(credentialDirectory,'posta-intake-main-anchor'),anchor,{mode:0o400});
 writeFileSync(join(credentialDirectory,'posta-intake-main-integrity-key'),targetKey,{mode:0o400});
 if(auth)writeFileSync(join(credentialDirectory,'posta-intake-auth-key'),Buffer.alloc(32,23),{mode:0o400});
 writeFileSync(join(credentialDirectory,'posta-intake-main-migration-source-key'),sourceKey,{mode:0o400});
 writeFileSync(pinPath,sha(anchor)+'\n',{mode:0o444});chmodSync(migration,0o550);chmodSync(mainPath,0o600);
 const calls=[],confirmedTypes=new Map();let remoteHead={...genesis},prepared,lastConfirm,phase='CONFIRMED';
 const connectAuthority=()=>createOperationalV2DispatchClient({bindings:authority.bindings,verifiedHandover:authority.verifiedHandover,channel:createOperationalV2DispatchChannelFixture({async exchange(method,body){
  const request=captureOperationalV2AuthorityRequest(method,JSON.parse(body));calls.push(method);let remoteState='UNCERTAIN';
  if(method==='observeHead'||method==='observeFinalization'){
   if(method==='observeHead'&&beforeObserveHead)await beforeObserveHead();
   remoteState=(method!=='observeFinalization'||finalized)&&['CONFIRMED','CANCELLED'].includes(phase)&&request.payload.expectedVersion===remoteHead.version&&request.payload.previousPosition===remoteHead.position&&request.payload.previousCommitment===remoteHead.commitment?'CONFIRMED':'UNCERTAIN';
  }
  else if(method==='observeFinalizationPrepared'){
   const current=prepared&&Object.keys(prepared).every(name=>request.payload[name]===prepared[name]);
   remoteState=finalized&&phase==='PREPARED'&&current&&lastConfirm&&Object.keys(lastConfirm).every(name=>request.payload[name]===lastConfirm[name])?'PREPARED':'UNCERTAIN';
  }
  else if(method==='discoverPrepared'){remoteState=['PREPARED','CANCELLING'].includes(phase)?phase:'UNCERTAIN';}
  else if(method==='reserve'){assert.ok(['CONFIRMED','CANCELLED'].includes(phase));prepared=request.payload;phase='PREPARED';}
  else if(method==='observe'){
   const matches=prepared&&Object.keys(prepared).every(field=>request.payload[field]===prepared[field]);
   remoteState=revisionReceipts&&request.payload.operationType==='campaign-revision'&&!matches?'UNCERTAIN':phase;
  }
  else if(method==='claimCancellation' && revisionReceipts){
   assert.equal(phase,'PREPARED');assert.deepEqual(request.payload,prepared);phase='CANCELLING';
  }
  else if(method==='finalizeCancellation' && revisionReceipts){
   assert.equal(phase,'CANCELLING');
   for(const field of Object.keys(prepared))assert.equal(request.payload[field],prepared[field]);
   remoteHead={position:request.payload.position,version:String(BigInt(request.payload.expectedVersion)+2n),commitment:request.payload.nextCommitment};
   phase='CANCELLED';
  }
  else if(method==='confirm'){assert.equal(request.payload.operationId,prepared.operationId);lastConfirm=request.payload;if(!holdConfirmation){remoteHead={position:request.payload.position,version:String(BigInt(request.payload.expectedVersion)+2n),commitment:request.payload.nextCommitment};confirmedTypes.set(prepared.operationId,prepared.operationType);phase='CONFIRMED';}}
  else throw new Error('Unexpected '+method);
  const defaultReply={transport:'RESPONSE_RECEIVED',remoteState,...(method==='discoverPrepared'&&['PREPARED','CANCELLING'].includes(phase)?{operation:prepared}:{}),clean:false,admission:false,ack:false};
  const probe=revisionReceipts?revisionRecoveryProbe?.(method,request.payload,defaultReply):undefined;
  return Buffer.from(JSON.stringify(buildOperationalV2AuthorityResponse(method,request,body,probe??defaultReply)));
 }})});
 const client=connectAuthority();
 const loadWithClient=selected=>loadOperationalMainCoordinatorContextFixture({mainPath,pinPath,credentialDirectory,
  mainFd:openSync(mainPath,'r+'),pinFd:openSync(pinPath,'r'),uid:process.getuid(),gid:process.getgid()},selected);
 async function probeRecoveryReopen(){
  assert.equal(revisionReceipts,true);
  const probe=connectAuthority();let context;
  try{context=await loadWithClient(probe);return context.status();}
  finally{context?.close();await probe.closeAndWait();}
 }
 return {root,migration,mainPath,sourcePath,credentialDirectory,calls,client,probeRecoveryReopen,confirmedOperationCounts(){const schedule=[...confirmedTypes.values()].filter(type=>['schedule-stage','schedule-publish'].includes(type)).length;return {schedule,other:confirmedTypes.size-schedule,total:confirmedTypes.size};},holdConfirm(){holdConfirmation=true;},releaseConfirm(){holdConfirmation=false;},setRevisionRecoveryCancelling(){assert.equal(revisionReceipts,true);assert.equal(prepared?.operationType,'campaign-revision');assert.equal(phase,'PREPARED');phase='CANCELLING';},forceUnknownObserveHead(){phase='UNCERTAIN';},confirmRemotely(){remoteHead={position:lastConfirm.position,version:String(BigInt(lastConfirm.expectedVersion)+2n),commitment:lastConfirm.nextCommitment};phase='CONFIRMED';},confirmSyntheticFixtureHead(head){assert.equal(process.env.POSTA_TEST_SLICE,'1');assert.equal(head.position,String(BigInt(remoteHead.position)+1n));assert.equal(head.version,String(BigInt(remoteHead.version)+2n));remoteHead={position:head.position,version:head.version,commitment:head.commitment};phase='CONFIRMED';},replacePrepared(){prepared={...prepared,operationId:"different-operation"};lastConfirm=null;},load(){return loadWithClient(client);},async close(){await client.closeAndWait();sourceKey.fill(0);targetKey.fill(0);chmodSync(migration,0o700);rmSync(root,{recursive:true,force:true});}};
}
export function createMainV3Supervisor(context,mode='normal',scheduler=false,certificate=false,fixtureClockErrorNs=10000000n) {
 const main=assertOperationalMainCoordinatorContext(context),identity={localGeneration:'22222222-2222-4222-8222-222222222222',bootId:'11111111-1111-4111-8111-111111111111',supervisorInvocationId:'2'.repeat(32),coordinatorInvocationId:'1'.repeat(32),releaseSha256:'4'.repeat(64),...Object.fromEntries(['installationId','generationId','epochId','storeId','mainDev','mainIno'].map(name=>[name,main[name]]))};
 const canonical=value=>value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
 return createOperationalSupervisorSessionFixture({invocationId:'1'.repeat(32),bootId:identity.bootId,close(){},poll(){},async exchange(request){const real=BigInt(Date.now())*1000000n,clock={source:'linux-adjtimex',bootId:identity.bootId,kernelState:0,kernelStatus:0,realtimeNs:String(real),monotonicNs:String(process.hrtime.bigint()),maxErrorNs:String(fixtureClockErrorNs),lowerNs:String(real-fixtureClockErrorNs),upperNs:String(real+fixtureClockErrorNs)};
 const response={...request,...(request.op==='mode'?{mode,recoveryRequestSha256:mode==='recovery'?'5'.repeat(64):null,identity,...(certificate?{protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V4',providerDiagnosticsConfigured:mode==='normal',ingressConfigured:mode==='normal',certificateConfigured:mode==='normal'}:scheduler?{protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V2',providerDiagnosticsConfigured:true}:{})}:request.op==='clock'?{identity,available:true,clock}:request.op==='begin'?{scopeId:'3'.repeat(64),identity,...(scheduler&&['schedule-stage','schedule-publish','queue-resume'].includes(request.operationKind)?{clock}:{})}:{ended:true})};return Buffer.from(JSON.stringify(canonical(response))+'\n');}});
}
export function createMainV3Diagnostics(context, onRead) {
  const identity=assertOperationalMainCoordinatorContext(context),uuid='11111111-1111-4111-8111-111111111111';
  const config={protocol:'POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V1',installationId:identity.installationId,generationId:identity.generationId,epochId:identity.epochId,tenantId:identity.tenantId,sender:'owner@example.invalid',region:'us-east-2',accountId:'123456789012',roleArn:'arn:aws:iam::123456789012:role/ReadOnlyPosta',identity:'example.invalid',configurationSet:'posta-marketing',topicArn:'arn:aws:sns:us-east-2:123456789012:posta',subscriptionArn:`arn:aws:sns:us-east-2:123456789012:posta:${uuid}`,appUrl:'https://posta.example.invalid',ownerEmail:'owner@example.invalid',sendEnabled:true,providerMode:'ses'};
  let request;
  const channel=createProviderDiagnosticsChannelFixture({role:'coordinator',config,async write(value){request=value;},async read(){
   const diagnostic={configuration:providerDiagnosticBinding(config),checkedAt:new Date().toISOString(),ready:true,remaining:1000,maxSendRate:1,reason:'observed'};
   return {...request,diagnostic:onRead?await onRead(request.sequence,diagnostic):diagnostic};
  },close(){}});
  return {channel,config};
}
