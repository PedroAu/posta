// Test-only: bound recovery is interrupted after MAIN commit and before spool update.
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { privateIntakeFixture } from './private-intake-fixture.mjs';
import { createBoundPrivateAsyncRecovery, createFixtureBoundBarrierRecovery } from '../../server/intake/private-async-spool.mjs';
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from '../../server/intake/async-commit-executor.mjs';
import { computeMainCommitment } from '../../server/intake/main-checkpoint.mjs';
import { createOperationalIngressStagingFixture, submitOperationalIngressStaging, readOperationalIngressStaging, takeOperationalIngressStagedBody, finishOperationalIngressStagingClosed } from '../../server/intake/operational-ingress-staging-channel.mjs';
if (process.env.NODE_ENV !== 'test' || process.platform !== 'linux') throw Error('fixture only');
const ref={version:2,installationId:'i',tenantId:'t',jobId:'j',contactId:'c',email:'person@example.invalid',subscriptionEpochId:'epoch',purposeId:'purpose',consentSnapshot:[{epochId:'epoch',purposeId:'purpose',active:true}]};
const options={ordered:true,resolveToken(token){if(token!=='fixture-secret-token')throw Error('unknown');return {deliveryId:'delivery',reference:Buffer.from(JSON.stringify(ref))};}};
const mode=process.argv[2], existing=mode==='reopen'?JSON.parse(process.argv[3]):null;
const scenario=process.env.POSTA_FIXTURE_SCENARIO ?? 'success';
let mainGenesis;
if(mode==='reopen' && scenario==='unknown-head') options.authorityFactory=(_genesis,authority)=>({...authority,async observeHead(){return {transport:'UNKNOWN'};}});
if(mode==='reopen' && scenario==='lost-confirm') options.authorityFactory=(_genesis,authority)=>({...authority,async confirm(request){const value=await authority.confirm(request);return request.operationType==='replay-spool'?{transport:'UNKNOWN'}:value;}});
if(mode==='reopen' && scenario==='fence-lost') options.withGlobalLock=async fn=>{let checks=0;return fn({assertHeld:()=>++checks<4});};
if(mode==='write') options.authorityFactory=(_genesis,authority)=>({...authority,async reserve(request){
  if(request.operationType==='replay-spool') {
    // This exercises the fixture's existing in-process global lock only.
    await assert.rejects(f.coordinator.submitUnsubscribe('fixture-secret-token'));
    console.log(JSON.stringify({directory:dirname(f.spoolPath),genesis:f.genesis,mainGenesis,point:'before-spool-reserve'}));
    await new Promise(()=>setInterval(()=>{},1000));
  }
  return authority.reserve(request);
}});
const f=privateIntakeFixture(options,existing?{dir:existing.directory,genesis:existing.genesis}:undefined);
const db=new DatabaseSync(join(dirname(f.spoolPath),'main.sqlite'));
let executor,recovery;
try {
  if(mode==='write') {
    db.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT,mode TEXT,provider_id TEXT);
      CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER);
      CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email));
      CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id));
      CREATE TABLE intake_replay_effects(installation TEXT,tenant TEXT,epoch_id TEXT,purpose_id TEXT,PRIMARY KEY(installation,tenant,epoch_id,purpose_id));
      CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT,PRIMARY KEY(installation,intent_id));
      CREATE TABLE job_feedback(job TEXT PRIMARY KEY,status TEXT,created TEXT);
      CREATE TABLE provider_events(id TEXT PRIMARY KEY,provider_id TEXT,type TEXT,created TEXT);
      CREATE TABLE sns_event_identities(topic_arn TEXT,message_id TEXT,digest_version INTEGER,digest BLOB,mapping_digest BLOB,PRIMARY KEY(topic_arn,message_id));
      INSERT INTO jobs VALUES('j','t','c','person@example.invalid','queued','ses','provider');
      INSERT INTO contacts VALUES('c','t','person@example.invalid','subscribed',1);
      INSERT INTO intake_subscription_epochs VALUES('t','c','epoch','purpose',1);
      CREATE TABLE intake_job_consent(job TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,created TEXT);
      CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT);
      INSERT INTO intake_job_consent VALUES('j','t','c','epoch','purpose','fixture');`);
    db.exec(FRESHNESS_JOURNAL_SCHEMA.head);db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    const identity={...f.identity,storeId:'main'},common={integrityKey:f.integrityKey,assertFence:()=>{},maxRows:1000,maxBytes:100000,maxJournalEntries:100};
    db.exec('BEGIN');const snapshot=computeMainCommitment({db,...identity,...common});db.exec('ROLLBACK');
    mainGenesis={position:'0',version:'0',commitment:'b'.repeat(64),snapshot:snapshot.commitment};
    db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(mainGenesis.position,mainGenesis.version,mainGenesis.commitment,mainGenesis.snapshot);
    f.external.exec("CREATE TABLE main_authority(state TEXT,version TEXT,position TEXT,commitment TEXT,operation_id TEXT); INSERT INTO main_authority VALUES('CONFIRMED','0','0','"+'b'.repeat(64)+"',NULL)");
    const channel=createOperationalIngressStagingFixture(32,'coordinator'),receiver=createOperationalIngressStagingFixture(33,'receiver');
    const processing=(async()=>{const stage=await readOperationalIngressStaging(channel);const request=takeOperationalIngressStagedBody(channel,stage);assert.equal((await f.coordinator.submitUnsubscribe(new TextDecoder().decode(request.body))).status,'persisted');await finishOperationalIngressStagingClosed(channel,stage);})();
    const [,result]=await Promise.all([processing,submitOperationalIngressStaging(receiver,'unsubscribe',Buffer.from('fixture-secret-token'))]);
    assert.equal(result.httpStatus,503);assert.equal(result.ack,false);
  } else if(mode==='reopen') mainGenesis=existing.mainGenesis; else throw Error('fixture only');
  const authority={
    async reserve(r){const s=f.external.prepare('SELECT * FROM main_authority').get();if(s.state!=='CONFIRMED'||s.version!==r.expectedVersion||s.position!==r.previousPosition||s.commitment!==r.previousCommitment)return {transport:'UNKNOWN'};f.external.prepare("UPDATE main_authority SET state='PREPARED',operation_id=?").run(r.operationId);return {transport:'RESPONSE_RECEIVED'};},
    async confirm(r){const s=f.external.prepare('SELECT * FROM main_authority').get();if(s.state!=='PREPARED'||s.operation_id!==r.operationId)return {transport:'UNKNOWN'};f.external.prepare("UPDATE main_authority SET state='CONFIRMED',version=?,position=?,commitment=?,operation_id=NULL").run((BigInt(r.expectedVersion)+2n).toString(),r.position,r.nextCommitment);return {transport:'RESPONSE_RECEIVED'};},
    async observe(r){const s=f.external.prepare('SELECT * FROM main_authority').get();return {transport:'RESPONSE_RECEIVED',remoteState:s.state==='PREPARED'&&s.operation_id===r.operationId?'PREPARED':s.state==='CONFIRMED'&&s.commitment===r.nextCommitment?'CONFIRMED':'UNCERTAIN'};},
  };
  executor=createAsyncCommitExecutor({db,...f.identity,storeId:'main',integrityKey:f.integrityKey,assertFence:()=>{},maxRows:1000,maxBytes:100000,maxJournalEntries:100,authority,genesis:mainGenesis,resourceKind:'main',requireScopedGuard:true});
  recovery=(mode==='reopen'?createFixtureBoundBarrierRecovery:createBoundPrivateAsyncRecovery)({spool:f.spool,mainDb:db,getMainRunner:()=>executor.run,policy:{allowCurrent:true,allowHistorical:false},verifySns:async()=>{},batchSize:1});
  if(mode==='write') { await recovery.drain(); throw Error('expected kill before spool commit'); }
  const read=new DatabaseSync(f.spoolPath,{readOnly:true});
  try {
    assert.equal(read.prepare("SELECT count(*) n FROM intake_spool_intents WHERE state='pending'").get().n,1);
    assert.equal(read.prepare("SELECT count(*) n FROM intake_spool_conflicts WHERE detected_at='POSTA_INTERNAL_REPLAY_BARRIER_V1'").get().n,1);
    const effects=()=>({applied:db.prepare('SELECT count(*) n FROM intake_replay_applied').get().n,audit:db.prepare('SELECT count(*) n FROM intake_consent_audit').get().n,suppression:db.prepare('SELECT count(*) n FROM suppressions').get().n,status:db.prepare('SELECT status FROM jobs').get().status});
    const before=effects();assert.equal(before.applied,1);assert.equal(before.audit,1);assert.equal(before.suppression,1);assert.equal(before.status,'suppressed');
    if(scenario==='success') {
      const recovered=await recovery.drain();assert.equal(recovered.applied,1);assert.equal(recovered.remaining,false);assert.equal(recovered.clean,false);assert.equal(recovered.httpAcknowledgementPermitted,false);
    } else await assert.rejects(recovery.drain(),/reconciliation/);
    await assert.rejects(f.coordinator.submitUnsubscribe('fixture-secret-token'));
    assert.deepEqual(effects(),before);
    assert.equal(read.prepare(`SELECT count(*) n FROM intake_spool_intents WHERE state='${['success','lost-confirm'].includes(scenario)?'applied':'pending'}'`).get().n,1);
    assert.equal(read.prepare("SELECT count(*) n FROM intake_spool_conflicts WHERE detected_at='POSTA_INTERNAL_REPLAY_BARRIER_V1'").get().n,1);
    console.log(JSON.stringify({scenario,mainPreexisting:true,boundOriginalExecutor:true,localConcurrentIngressDenied:true,crashAfterMainCommit:true,persistedBarrier:true,resumedUnderBarrier:scenario==='success',duplicateEffects:false,clean:false,ack:false,send:false}));
  } finally {read.close();}
} finally {await recovery?.close();executor?.close();db.close();await f.coordinator.close();f.external.close();}
