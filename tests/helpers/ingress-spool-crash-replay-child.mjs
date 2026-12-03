// Test-only: process death after confirmed local persistence, then replay.
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { privateIntakeFixture } from './private-intake-fixture.mjs';
import { createPrivateAsyncRecovery } from '../../server/intake/private-async-spool.mjs';
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from '../../server/intake/async-commit-executor.mjs';
import { computeMainCommitment } from '../../server/intake/main-checkpoint.mjs';
import { createOperationalIngressStagingFixture, submitOperationalIngressStaging, readOperationalIngressStaging, takeOperationalIngressStagedBody, finishOperationalIngressStagingClosed } from '../../server/intake/operational-ingress-staging-channel.mjs';

if (process.env.NODE_ENV !== 'test' || process.platform !== 'linux') throw Error('fixture only');
const reference = { version:2, installationId:'i', tenantId:'t', jobId:'j', contactId:'c', email:'person@example.invalid', subscriptionEpochId:'epoch', purposeId:'purpose', consentSnapshot:[{epochId:'epoch',purposeId:'purpose',active:true}] };
const options = { ordered:true, resolveToken(token) {
  if (token !== 'fixture-secret-token') throw Error('unknown');
  return { deliveryId:'delivery', reference:Buffer.from(JSON.stringify(reference)) };
} };

if (process.argv[2] === 'write') {
  const f = privateIntakeFixture(options);
  const channel = createOperationalIngressStagingFixture(32, 'coordinator');
  const receiver = createOperationalIngressStagingFixture(33, 'receiver');
  const processing = (async () => {
    const stage = await readOperationalIngressStaging(channel);
    const request = takeOperationalIngressStagedBody(channel, stage);
    assert.equal(request.kind, 'unsubscribe');
    const outcome = await f.coordinator.submitUnsubscribe(new TextDecoder('utf8', {fatal:true}).decode(request.body));
    assert.equal(outcome.status, 'persisted');
    await finishOperationalIngressStagingClosed(channel, stage);
  })();
  const [, response] = await Promise.all([processing, submitOperationalIngressStaging(receiver, 'unsubscribe', Buffer.from('fixture-secret-token'))]);
  assert.equal(response.httpStatus, 503); assert.equal(response.ack, false);
  console.log(JSON.stringify({directory:dirname(f.spoolPath),genesis:f.genesis,persisted:true,httpStatus:503}));
  await new Promise(() => setInterval(() => {}, 1000));
} else if (process.argv[2] === 'replay') {
  const existing = JSON.parse(process.argv[3]);
  const f = privateIntakeFixture(options, {dir:existing.directory, genesis:existing.genesis});
  let db, executor, recovery;
  try {
    assert.equal((await f.coordinator.submitUnsubscribe('fixture-secret-token')).status, 'duplicate');
    db = new DatabaseSync(join(existing.directory, 'main.sqlite'));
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
    db.exec(FRESHNESS_JOURNAL_SCHEMA.head); db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    const identity = {...f.identity,storeId:'main'};
    const common = {integrityKey:f.integrityKey,assertFence:()=>{},maxRows:1000,maxBytes:100000,maxJournalEntries:100};
    db.exec('BEGIN'); const snapshot = computeMainCommitment({db,...identity,...common}); db.exec('ROLLBACK');
    const genesis = {position:'0',version:'0',commitment:'b'.repeat(64),snapshot:snapshot.commitment};
    db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position,genesis.version,genesis.commitment,genesis.snapshot);
    const state={state:'CONFIRMED',version:'0',position:'0',commitment:genesis.commitment};
    const authority={
      async reserve(r){ if(state.state!=='CONFIRMED'||state.version!==r.expectedVersion||state.position!==r.previousPosition||state.commitment!==r.previousCommitment)return {transport:'UNKNOWN'}; Object.assign(state,{state:'PREPARED',operationId:r.operationId});return {transport:'RESPONSE_RECEIVED'}; },
      async confirm(r){if(state.state!=='PREPARED'||state.operationId!==r.operationId)return {transport:'UNKNOWN'};Object.assign(state,{state:'CONFIRMED',version:(BigInt(r.expectedVersion)+2n).toString(),position:r.position,commitment:r.nextCommitment});return {transport:'RESPONSE_RECEIVED'};},
      async observe(r){return {transport:'RESPONSE_RECEIVED',remoteState:state.state==='PREPARED'&&state.operationId===r.operationId?'PREPARED':state.state==='CONFIRMED'&&state.commitment===r.nextCommitment?'CONFIRMED':'UNCERTAIN'};},
    };
    executor=createAsyncCommitExecutor({db,...identity,...common,authority,genesis,resourceKind:'main'});
    recovery=createPrivateAsyncRecovery({spool:f.spool,mainDb:db,mainTransactionRunner:executor.run,policy:{allowCurrent:true,allowHistorical:false},verifySns:async()=>{},batchSize:2});
    const first=await recovery.drain();
    assert.equal(first.applied,1); assert.equal(first.clean,false); assert.equal(first.httpAcknowledgementPermitted,false);
    assert.equal(db.prepare('SELECT status FROM contacts').get().status,'unsubscribed');
    assert.equal(db.prepare('SELECT status FROM jobs').get().status,'suppressed');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM suppressions').get().n,1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n,1);
    const second=await recovery.drain(); assert.equal(second.applied,0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n,1);
    console.log(JSON.stringify({reopenedInNewProcess:true,duplicate:true,replayApplied:1,replayAgain:0,clean:false,ack:false,send:false}));
  } finally { recovery?.close(); executor?.close(); db?.close(); await f.coordinator.close(); f.external.close(); }
} else throw Error('fixture only');
