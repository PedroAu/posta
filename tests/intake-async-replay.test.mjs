import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createNonceAllocator } from '../server/intake/envelope.mjs';
import { initializeManagedSpoolSchema } from '../server/intake/spool-schema.mjs';
import { createSpoolStore } from '../server/intake/spool-store.mjs';
import { createUnsubscribeReplay } from '../server/intake/replay.mjs';
import { createSnsReplay } from '../server/intake/sns-replay.mjs';
import { InvalidSnsMessageError } from '../server/ses-events.mjs';
import { computeSpoolCommitment } from '../server/intake/spool-checkpoint.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { SUPPRESSION_PROVENANCE_CANDIDATE_SQL } from '../server/intake/suppression-provenance-candidate.mjs';

function fixture(kind, failure = '', scenario = '') {
  let injected = failure;
  const fixtureDir = mkdtempSync(join(tmpdir(), 'posta-async-replay-'));
  const spoolDb = new DatabaseSync(join(fixtureDir, 'spool.sqlite'));
  const mainDb = new DatabaseSync(join(fixtureDir, 'main.sqlite'));
  spoolDb.exec('BEGIN'); initializeManagedSpoolSchema(spoolDb); spoolDb.exec('COMMIT');
  createNonceAllocator(spoolDb, undefined, 'managed').initialize({ installationId: 'i', purpose: 'payload', epochId: 'e', prefix: Buffer.from([1,2,3,4]) });
  mainDb.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT,mode TEXT,provider_id TEXT);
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
    INSERT INTO intake_subscription_epochs VALUES('t','c','epoch','purpose',1);`);
  mainDb.exec("CREATE TABLE intake_job_consent(job TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,created TEXT); CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT); INSERT INTO intake_job_consent VALUES('j','t','c','epoch','purpose','fixture')");
  if (['provenance-write', 'provenance-existing', 'provenance-ambiguous'].includes(failure)) {
    mainDb.exec(SUPPRESSION_PROVENANCE_CANDIDATE_SQL);
    if (failure === 'provenance-write') mainDb.exec("CREATE TRIGGER fixture_fail_provenance BEFORE INSERT ON intake_suppression_causes_candidate BEGIN SELECT RAISE(ABORT,'fixture'); END");
    if (failure === 'provenance-existing') mainDb.exec("INSERT INTO suppressions VALUES('t','PERSON@example.invalid','historical')");
    if (failure === 'provenance-ambiguous') mainDb.exec("INSERT INTO suppressions VALUES('t','PERSON@example.invalid','historical'); INSERT INTO suppressions VALUES('t','person@example.invalid','historical')");
  }
  if (failure === 'legacy-existing') mainDb.exec("INSERT INTO suppressions VALUES('t','PERSON@example.invalid','historical')");
  if (failure === 'legacy-ambiguous') mainDb.exec("INSERT INTO suppressions VALUES('t','PERSON@example.invalid','historical'); INSERT INTO suppressions VALUES('t','person@example.invalid','historical')");
  if (kind === 'unsubscribe') mainDb.exec("INSERT INTO jobs VALUES('old-address','t','c','old@example.invalid','queued','ses','p-old'); INSERT INTO jobs VALUES('same-address-case','t','other','PERSON@EXAMPLE.INVALID','queued','ses','p-case'); INSERT INTO jobs VALUES('other-contact','t','other','other@example.invalid','queued','ses','p-other'); INSERT INTO jobs VALUES('other-tenant','other','c','old@example.invalid','queued','ses','p-cross')");
  if (failure === 'historical-nul') mainDb.prepare("UPDATE jobs SET email=CAST(? AS TEXT) WHERE id='j'").run(Buffer.concat([Buffer.from('person@example.invalid'), Buffer.from([0]), Buffer.from('unexpected')]));
  if (failure === 'sns-historical-nul') mainDb.prepare("UPDATE jobs SET email=CAST(? AS TEXT) WHERE id='j'").run(Buffer.concat([Buffer.from('person@example.invalid'), Buffer.from([0]), Buffer.from('unexpected')]));
  if (failure === 'sns-tenant-nul') mainDb.prepare("UPDATE jobs SET tenant=CAST(? AS TEXT) WHERE id='j'").run(Buffer.from([0x74, 0x00, 0x78]));
  if (failure === 'contact-nul') {
    const other = Buffer.from([0x63, 0x00, 0x78]);
    mainDb.prepare("UPDATE jobs SET contact=CAST(? AS TEXT) WHERE id='j'").run(other);
    mainDb.prepare("UPDATE intake_job_consent SET contact=CAST(? AS TEXT) WHERE job='j'").run(other);
    mainDb.prepare("INSERT INTO intake_subscription_epochs VALUES('t',CAST(? AS TEXT),'epoch','purpose',1)").run(other);
  }
  if (failure === 'epoch-nul') mainDb.prepare("INSERT INTO intake_subscription_epochs VALUES('t','c',CAST(? AS TEXT),'other-purpose',1)").run(Buffer.concat([Buffer.from('other-epoch'), Buffer.from([0, 0x78])]));
  if (scenario && kind === 'unsubscribe') mainDb.exec("UPDATE intake_subscription_epochs SET current=0; INSERT INTO intake_subscription_epochs VALUES('t','c','later','purpose',1)");
  if (scenario === 'sns-case') mainDb.exec("UPDATE contacts SET email='PERSON@example.invalid'");
  if (['sns-early','sns-early-journal','sns-early-rollback','sns-early-missing-lease'].includes(scenario)) mainDb.exec("UPDATE jobs SET provider_id=NULL WHERE id='j'");
  if (['sns-early-journal','sns-early-rollback','sns-early-missing-lease'].includes(scenario)) {
    mainDb.exec("ALTER TABLE jobs ADD COLUMN error TEXT; UPDATE jobs SET status='processing' WHERE id='j'; CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE maintenance_operations(operation_id TEXT PRIMARY KEY,lease_key TEXT,installation_id TEXT,kind TEXT,state TEXT); CREATE TABLE maintenance_send_attempts(attempt_id TEXT PRIMARY KEY,operation_id TEXT,tenant_id TEXT,job_id TEXT,channel TEXT,state TEXT,finished_at TEXT,provider_id TEXT); INSERT INTO maintenance_operations VALUES('op','lease','i','worker','open'); INSERT INTO maintenance_send_attempts VALUES('attempt','op','t','j','worker','prepared',NULL,NULL)");
    if (scenario !== 'sns-early-missing-lease') mainDb.exec("INSERT INTO meta VALUES('lease','worker')");
    if (scenario === 'sns-early-rollback') mainDb.exec("CREATE TRIGGER fixture_block_completion BEFORE UPDATE OF status ON jobs WHEN NEW.status='accepted' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  }
  if (scenario === 'sns-ambiguous') mainDb.exec("INSERT INTO jobs VALUES('foreign','foreign','other','person@example.invalid','queued','ses','provider')");
  const clock = { now: () => new Date('2026-11-05T12:00:00Z') };
  const keyProvider = { activeWrite(_i,p) { return { key: Buffer.alloc(32,p === 'payload' ? 1 : 2), keyId:p, epochId:'e', proof:'fixture' }; }, readById(_i,p) { return { key:Buffer.alloc(32,p === 'payload' ? 1 : 2) }; } };
  const spoolOptions = { db: spoolDb, installationId:'i', tenantId:'t', generationId:'g', policyVersion:'p', maxRecords:30, maxPayloadBytes:4096, clock, keyProvider, attestationVerifier:{ verifyWrite:({materialCommitment}) => ({ valid:true, materialUnique:true, continuity:true, materialCommitment }) }, withIdentityLock:(_id,fn)=>fn(), schemaMode:'managed' };
  const initialStore = createSpoolStore(spoolOptions);
  let plaintext, fields;
  if (kind === 'unsubscribe') {
    const ref = { version:scenario === 'unscoped' ? 1 : 2,installationId:'i',tenantId:'t',jobId:'j',contactId:'c',email:'person@example.invalid',subscriptionEpochId:'epoch',purposeId:'purpose' };
    if (scenario !== 'unscoped') ref.consentSnapshot = !scenario || scenario === 'scoped-later' ? [{ epochId:'epoch',purposeId:'purpose',active:true }] : [{ epochId:'epoch',purposeId:'purpose',active:false }, { epochId:'later',purposeId:'purpose',active:true }];
    if (failure === 'epoch-nul') ref.consentSnapshot.push({ epochId:'other-epoch', purposeId:'other-purpose', active:true });
    plaintext = Buffer.from(JSON.stringify(ref));
    fields = ['delivery'];
  } else {
    const recipients = [{emailAddress:'person@example.invalid'}];
    if (['sns-partial', 'sns-ambiguous'].includes(scenario)) recipients.push({emailAddress:'missing@example.invalid'});
    const event = { eventType:'Complaint',mail:{messageId:'provider'},complaint:{complainedRecipients:recipients} };
    const envelope = { Type:'Notification',Message:JSON.stringify(event),MessageId:'message',Timestamp:'2026-11-05T12:00:00.000Z',TopicArn:'topic',SignatureVersion:'2',Signature:'fixture',SigningCertURL:'fixture' };
    plaintext = Buffer.from(JSON.stringify({ version:1,envelope })); fields=['topic','message'];
  }
  const id = initialStore.persist({ kind,deliveryFields:fields,verifiedDigest:createHash('sha256').update(plaintext).digest(),plaintext }).id;
  const executors = [];
  const states = {};
  for (const [name,db,compute] of [['main',mainDb,computeMainCommitment], ['spool',spoolDb,computeSpoolCommitment]]) {
    db.exec(FRESHNESS_JOURNAL_SCHEMA.head); db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    const identity = { installationId:'i',storeId:name,generationId:'g',epochId:'e',policyVersion:'p' };
    const options = { db,...identity,integrityKey:Buffer.alloc(32,3),assertFence:()=>true,maxRows:1000,maxBytes:100000 };
    db.exec('BEGIN'); const snapshot=compute(options); db.exec('ROLLBACK');
    const genesis={position:'0',version:'0',commitment:'a'.repeat(64),snapshot:snapshot.commitment};
    db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position,genesis.version,genesis.commitment,genesis.snapshot);
    const state=states[name]={ state:'CONFIRMED',version:'0',position:'0',commitment:genesis.commitment,operationId:null };
    const authority={
      async reserve(req) { if(state.state!=='CONFIRMED'||state.version!==req.expectedVersion||state.position!==req.previousPosition||state.commitment!==req.previousCommitment) return {transport:'UNKNOWN'}; state.state='PREPARED'; state.operationId=req.operationId; if(injected===`${name}-reserve`) return {transport:'UNKNOWN'}; return {transport:'RESPONSE_RECEIVED'}; },
      async confirm(req) { if(injected===`${name}-confirm`) return {transport:'UNKNOWN'}; assert.equal(state.operationId,req.operationId); state.state='CONFIRMED'; state.version=(BigInt(req.expectedVersion)+2n).toString();state.position=req.position;state.commitment=req.nextCommitment; return {transport:'RESPONSE_RECEIVED'}; },
      async observe(req) { if(injected===`${name}-observe` && state.state==='CONFIRMED') return {transport:'UNKNOWN'}; return {transport:'RESPONSE_RECEIVED',remoteState:state.state==='PREPARED'&&state.operationId===req.operationId?'PREPARED':state.state==='CONFIRMED'&&state.commitment===req.nextCommitment?'CONFIRMED':'UNCERTAIN'}; }
    };
    executors.push(createAsyncCommitExecutor({...options,authority,genesis,maxJournalEntries:100,resourceKind:name}));
  }
  let held=false;
  const lock=async (_id,fn)=>{ if(held)throw Error('busy');held=true; try{return await fn({assertHeld:()=>held});}finally{held=false;} };
  const make=(verifySns=async()=>{}, asyncLock=lock)=> {
    const spoolStore=createSpoolStore(spoolOptions);
    const common={spoolDb,mainDb,spoolStore,installationId:'i',tenantId:'t',policyVersion:'p',clock,withIdentityLock:(_id,fn)=>fn(),withAsyncIdentityLock:asyncLock,mainTransactionRunner:executors[0].run,spoolTransactionRunner:injected==='before-spool'?async()=>{throw Error('injected');}:executors[1].run,candidateProvenance:['provenance-write','provenance-existing','provenance-ambiguous'].includes(failure)};
    return kind==='unsubscribe'?createUnsubscribeReplay({...common,policy:{allowCurrent:true,allowHistorical:!!scenario}}):createSnsReplay({...common,verifySns});
  };
  return {id,mainDb,spoolDb,make,states,mainExecutor:executors[0],clearFailure(){injected="";},close(){for(const x of executors)x.close();mainDb.close();spoolDb.close();rmSync(fixtureDir,{recursive:true,force:true});}};
}

for (const kind of ['unsubscribe', 'sns']) {
  test(`failed provenance write rolls back ${kind} suppression and replay effects`, async () => {
    const f = fixture(kind, 'provenance-write');
    try {
      await assert.rejects(f.make().replayAsync(f.id));
      assert.equal(f.mainDb.prepare('SELECT count(*) n FROM suppressions').get().n, 0);
      assert.equal(f.mainDb.prepare('SELECT count(*) n FROM intake_suppression_causes_candidate').get().n, 0);
      assert.equal(f.mainDb.prepare('SELECT count(*) n FROM intake_replay_applied').get().n, 0);
      assert.equal(f.mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status, 'subscribed');
      assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='epoch'").get().current, 1);
      assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'pending');
      assert.equal(f.mainExecutor.status().uncertain, true);
    } finally { f.close(); }
  });
  test(`preexisting suppression keeps an unknown cause when ${kind} is replayed`, async () => {
    const f = fixture(kind, 'provenance-existing');
    try {
      const replay = f.make();
      assert.equal((await replay.replayAsync(f.id)).status, 'applied');
      assert.equal((await replay.replayAsync(f.id)).status, 'already-applied');
      assert.equal(f.mainDb.prepare("SELECT count(*) n FROM intake_suppression_causes_candidate WHERE cause='unknown_legacy'").get().n, 1);
      assert.equal(f.mainDb.prepare('SELECT count(*) n FROM intake_suppression_causes_candidate').get().n, 2);
      assert.equal(f.mainDb.prepare('SELECT count(*) n FROM suppressions').get().n, 1);
    } finally { f.close(); }
  });
  test(`ambiguous historical suppressions leave ${kind} pending without partial effects`, async () => {
    const f = fixture(kind, 'provenance-ambiguous');
    try {
      await assert.rejects(f.make().replayAsync(f.id));
      assert.equal(f.mainDb.prepare('SELECT count(*) n FROM suppressions').get().n, 2);
      assert.equal(f.mainDb.prepare('SELECT count(*) n FROM intake_suppression_causes_candidate').get().n, 0);
      assert.equal(f.mainDb.prepare('SELECT count(*) n FROM intake_replay_applied').get().n, 0);
      assert.equal(f.mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status, 'subscribed');
      assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'pending');
    } finally { f.close(); }
  });
  test(`case-variant legacy suppression is reused during ${kind} replay without provenance`, async () => {
    const f = fixture(kind, 'legacy-existing');
    try {
      assert.equal((await f.make().replayAsync(f.id)).status, 'applied');
      assert.equal(f.mainDb.prepare('SELECT count(*) n FROM suppressions').get().n, 1);
      assert.equal(f.mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status, 'unsubscribed');
    } finally { f.close(); }
  });
  test(`ambiguous legacy suppressions abort ${kind} replay without provenance`, async () => {
    const f = fixture(kind, 'legacy-ambiguous');
    try {
      await assert.rejects(f.make().replayAsync(f.id));
      assert.equal(f.mainDb.prepare('SELECT count(*) n FROM suppressions').get().n, 2);
      assert.equal(f.mainDb.prepare('SELECT count(*) n FROM intake_replay_applied').get().n, 0);
      assert.equal(f.mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status, 'subscribed');
      assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'pending');
    } finally { f.close(); }
  });
}

test('journalled SNS replay updates a contact whose address differs only in case', async () => {
  const f = fixture('sns', '', 'sns-case');
  try {
    const replay = f.make();
    const outcome = await replay.replayAsync(f.id);
    assert.equal(outcome.status, 'applied');
    assert.equal(outcome.httpAcknowledgementPermitted, false);
    assert.equal(f.mainDb.prepare('SELECT status FROM contacts').get().status, 'unsubscribed');
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='j'").get().status, 'suppressed');
  } finally { f.close(); }
});

test('journalled SNS replay retains an early event without a provider mapping', async () => {
  const f = fixture('sns', '', 'sns-early');
  try {
    const replay = f.make();
    const outcome = await replay.replayAsync(f.id);
    assert.equal(outcome.status, 'deferred');
    assert.equal(outcome.reason, 'provider_mapping_unavailable');
    assert.equal(outcome.httpAcknowledgementPermitted, false);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'pending');
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.states.main.position, '0');
    assert.equal((await replay.replayAsync(f.id)).status, 'deferred');
    assert.equal(f.states.main.position, '0');
  } finally { f.close(); }
});

test('early SNS progresses after journalled synthetic provider completion', async () => {
  const f=fixture('sns','','sns-early-journal');
  const oldSend=process.env.SEND_ENABLED, oldTest=process.env.TEST_SEND_ENABLED;
  try {
    process.env.SEND_ENABLED='false'; process.env.TEST_SEND_ENABLED='false';
    const replay=f.make();
    assert.equal((await replay.replayAsync(f.id)).status,'deferred');
    await assert.rejects(f.mainExecutor.run({db:f.mainDb,phase:'provider-completion'},()=>true));
    const result=await f.mainExecutor.rehearseAcceptedProvider({tenantId:'t',jobId:'j',attemptId:'attempt',providerId:'provider'});
    assert.deepEqual(result.value,{recorded:true}); assert.equal(result.httpAcknowledgementPermitted,false);
    assert.equal(f.mainDb.prepare("SELECT state FROM maintenance_send_attempts WHERE attempt_id='attempt'").get().state,'accepted');
    assert.equal(f.mainDb.prepare("SELECT provider_id FROM jobs WHERE id='j'").get().provider_id,'provider');
    assert.equal((await replay.replayAsync(f.id)).status,'applied');
    assert.equal((await replay.replayAsync(f.id)).status,'already-applied');
    assert.equal(f.mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status,'unsubscribed');
    assert.equal(f.mainDb.prepare("SELECT count(*) n FROM intake_replay_applied").get().n,1);
  } finally {
    if(oldSend===undefined) delete process.env.SEND_ENABLED; else process.env.SEND_ENABLED=oldSend;
    if(oldTest===undefined) delete process.env.TEST_SEND_ENABLED; else process.env.TEST_SEND_ENABLED=oldTest;
    f.close();
  }
});

test('provider rehearsal rolls back attempt and job together on a local failure', async () => {
  const f=fixture('sns','','sns-early-rollback');
  const oldSend=process.env.SEND_ENABLED, oldTest=process.env.TEST_SEND_ENABLED;
  try {
    process.env.SEND_ENABLED='false'; process.env.TEST_SEND_ENABLED='false';
    await assert.rejects(f.mainExecutor.rehearseAcceptedProvider({tenantId:'t',jobId:'j',attemptId:'attempt',providerId:'provider'}),/uncertain/);
    assert.equal(f.mainDb.prepare("SELECT state FROM maintenance_send_attempts WHERE attempt_id='attempt'").get().state,'prepared');
    assert.equal(f.mainDb.prepare("SELECT provider_id FROM jobs WHERE id='j'").get().provider_id,null);
    assert.equal(f.states.main.state,'PREPARED');
    assert.equal(f.mainExecutor.status().uncertain,true);
  } finally {
    if(oldSend===undefined) delete process.env.SEND_ENABLED; else process.env.SEND_ENABLED=oldSend;
    if(oldTest===undefined) delete process.env.TEST_SEND_ENABLED; else process.env.TEST_SEND_ENABLED=oldTest;
    f.close();
  }
});

test('provider rehearsal refuses an attempt whose worker lease is missing', async () => {
  const f=fixture('sns','','sns-early-missing-lease');
  const oldSend=process.env.SEND_ENABLED, oldTest=process.env.TEST_SEND_ENABLED;
  try {
    process.env.SEND_ENABLED='false'; process.env.TEST_SEND_ENABLED='false';
    await assert.rejects(f.mainExecutor.rehearseAcceptedProvider({tenantId:'t',jobId:'j',attemptId:'attempt',providerId:'provider'}),/uncertain/);
    assert.equal(f.mainDb.prepare("SELECT state FROM maintenance_send_attempts WHERE attempt_id='attempt'").get().state,'prepared');
    assert.equal(f.mainDb.prepare("SELECT provider_id FROM jobs WHERE id='j'").get().provider_id,null);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state,'pending');
  } finally {
    if(oldSend===undefined) delete process.env.SEND_ENABLED; else process.env.SEND_ENABLED=oldSend;
    if(oldTest===undefined) delete process.env.TEST_SEND_ENABLED; else process.env.TEST_SEND_ENABLED=oldTest;
    f.close();
  }
});

test('unknown provider-completion confirmation does not allow replay or a second completion', async () => {
  const f=fixture('sns','main-confirm','sns-early-journal');
  const oldSend=process.env.SEND_ENABLED, oldTest=process.env.TEST_SEND_ENABLED;
  try {
    process.env.SEND_ENABLED='false'; process.env.TEST_SEND_ENABLED='false';
    const args={tenantId:'t',jobId:'j',attemptId:'attempt',providerId:'provider'};
    await assert.rejects(f.mainExecutor.rehearseAcceptedProvider(args),/uncertain/);
    assert.equal(f.mainDb.prepare("SELECT state FROM maintenance_send_attempts WHERE attempt_id='attempt'").get().state,'accepted');
    assert.equal(f.mainDb.prepare("SELECT provider_id FROM jobs WHERE id='j'").get().provider_id,'provider');
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state,'pending');
    assert.equal(f.mainExecutor.status().uncertain,true);
    await assert.rejects(f.mainExecutor.rehearseAcceptedProvider(args));
    await assert.rejects(f.make().replayAsync(f.id));
  } finally {
    if(oldSend===undefined) delete process.env.SEND_ENABLED; else process.env.SEND_ENABLED=oldSend;
    if(oldTest===undefined) delete process.env.TEST_SEND_ENABLED; else process.env.TEST_SEND_ENABLED=oldTest;
    f.close();
  }
});

test('provider rehearsal refuses production and enabled send gates before reservation', async () => {
  const f=fixture('sns','','sns-early-journal');
  const keys=['NODE_ENV','SEND_ENABLED','TEST_SEND_ENABLED'];
  const saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  try {
    const args={tenantId:'t',jobId:'j',attemptId:'attempt',providerId:'provider'};
    process.env.SEND_ENABLED='true'; process.env.TEST_SEND_ENABLED='false';
    await assert.rejects(f.mainExecutor.rehearseAcceptedProvider(args),/unavailable/);
    process.env.SEND_ENABLED='false'; process.env.NODE_ENV='production';
    await assert.rejects(f.mainExecutor.rehearseAcceptedProvider(args),/unavailable/);
    assert.equal(f.states.main.position,'0'); assert.equal(f.states.main.state,'CONFIRMED');
  } finally {
    for(const key of keys) { if(saved[key]===undefined) delete process.env[key]; else process.env[key]=saved[key]; }
    f.close();
  }
});

test('partial SNS correlation defers without journal writes but ambiguity quarantines', async () => {
  for (const scenario of ['sns-partial', 'sns-ambiguous']) {
    const f = fixture('sns', '', scenario);
    try {
      const replay = f.make();
      const outcome = await replay.replayAsync(f.id);
      assert.equal(outcome.status, scenario === 'sns-partial' ? 'deferred' : 'quarantine');
      if (scenario === 'sns-partial') assert.equal(outcome.reason, 'provider_mapping_unavailable');
      assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, scenario === 'sns-partial' ? 'pending' : 'quarantine');
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
      if (scenario === 'sns-partial') {
        assert.equal(f.states.main.position, '0');
        assert.equal((await replay.replayAsync(f.id)).status, 'deferred');
        assert.equal(f.states.main.position, '0');
      }
    } finally { f.close(); }
  }
});

test('journalled replay with scoped consent quarantines later grants and applies a captured new grant', async () => {
  for (const scenario of ['scoped-later', 'scoped-existing']) {
    const f = fixture('unsubscribe', '', scenario);
    try {
      const outcome = await f.make().replayAsync(f.id);
      const later = f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='later'").get().current;
      assert.equal(outcome.status, scenario === 'scoped-later' ? 'quarantine' : 'applied');
      assert.equal(later, scenario === 'scoped-later' ? 1 : 0);
      assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, scenario === 'scoped-later' ? 'quarantine' : 'applied');
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, scenario === 'scoped-later' ? 0 : 1);
      assert.equal(outcome.clean, false);
      assert.equal(outcome.httpAcknowledgementPermitted, false);
    } finally { f.close(); }
  }
});

test('journalled replay quarantines a historical address with hidden bytes', async () => {
  const f = fixture('unsubscribe', 'historical-nul');
  try {
    const result = await f.make().replayAsync(f.id);
    assert.equal(result.status, 'quarantine');
    assert.equal(result.httpAcknowledgementPermitted, false);
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='epoch'").get().current, 1);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'quarantine');
  } finally { f.close(); }
});

test('journalled replay quarantines a historical contact with hidden bytes', async () => {
  const f = fixture('unsubscribe', 'contact-nul');
  try {
    const result = await f.make().replayAsync(f.id);
    assert.equal(result.status, 'quarantine');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE contact='c' AND epoch_id='epoch'").get().current, 1);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'quarantine');
  } finally { f.close(); }
});

test('journalled replay quarantines a consent epoch with hidden bytes', async () => {
  const f = fixture('unsubscribe', 'epoch-nul');
  try {
    const result = await f.make().replayAsync(f.id);
    assert.equal(result.status, 'quarantine');
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_subscription_epochs WHERE current=1').get().n, 2);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'quarantine');
  } finally { f.close(); }
});

test('journalled SNS replay quarantines a historical address with hidden bytes', async () => {
  const f = fixture('sns', 'sns-historical-nul');
  try {
    const result = await f.make().replayAsync(f.id);
    assert.equal(result.status, 'quarantine');
    assert.equal(result.httpAcknowledgementPermitted, false);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM job_feedback').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'quarantine');
  } finally { f.close(); }
});

test('journalled SNS replay quarantines tenant identity with hidden bytes', async () => {
  const f = fixture('sns', 'sns-tenant-nul');
  try {
    const result = await f.make().replayAsync(f.id);
    assert.equal(result.status, 'quarantine');
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM job_feedback').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'quarantine');
  } finally { f.close(); }
});

test('journalled replay quarantines an unscoped legacy request without changing consent', async () => {
  const f = fixture('unsubscribe', '', 'unscoped');
  try {
    const outcome = await f.make().replayAsync(f.id);
    assert.equal(outcome.status, 'quarantine');
    assert.equal(outcome.httpAcknowledgementPermitted, false);
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='later'").get().current, 1);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'quarantine');
  } finally { f.close(); }
});

test('journalled SNS and unsubscribe replay commit each database, then repeat idempotently', async()=>{
  for(const kind of ['unsubscribe','sns']) { const f=fixture(kind); try {
    assert.equal((await f.make().replayAsync(f.id)).status,'applied');
    assert.equal((await f.make().replayAsync(f.id)).status,'already-applied');
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n,1);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n,1);
    if (kind === 'unsubscribe') {
      assert.equal(f.mainDb.prepare('SELECT current FROM intake_subscription_epochs').get().current,0);
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_consent_audit WHERE action='revoke'").get().n,1);
      assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='old-address'").get().status,'suppressed');
      assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='same-address-case'").get().status,'suppressed');
      assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='other-contact'").get().status,'queued');
      assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='other-tenant'").get().status,'queued');
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions WHERE email='old@example.invalid'").get().n,0);
    }
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state,'applied');
    assert.equal(f.states.main.state,'CONFIRMED'); assert.equal(f.states.spool.state,'CONFIRMED');
  } finally { f.close(); } }
});

test('failures at authority boundaries never claim clean and preserve committed effects',async()=>{
  for(const kind of ['unsubscribe','sns']) for(const phase of ['main-reserve','main-confirm','main-observe','spool-reserve','spool-confirm','spool-observe']) { const f=fixture(kind,phase);try {
    await assert.rejects(f.make().replayAsync(f.id),/reconciliation/);
    const mainCommitted=phase!=='main-reserve';
    const spoolCommitted=phase==='spool-confirm'||phase==='spool-observe';
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n,Number(mainCommitted),`${kind} ${phase}`);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n,Number(mainCommitted));
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state,spoolCommitted?'applied':'pending');
  }finally{f.close();} }
});

test('confirmed main commit recovers through its marker when spool was not started', async () => {
  for (const kind of ['unsubscribe', 'sns']) {
    const f = fixture(kind, 'before-spool');
    try {
      await assert.rejects(f.make().replayAsync(f.id), /reconciliation/);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 1);
      assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'pending');
      f.clearFailure();
      assert.equal((await f.make().replayAsync(f.id)).status, 'already-applied');
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 1);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 1);
      assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'applied');
    } finally { f.close(); }
  }
});

test('scoped replay recovers a confirmed main commit without repeating the revocation', async () => {
  const f = fixture('unsubscribe', 'before-spool', 'scoped-existing');
  try {
    await assert.rejects(f.make().replayAsync(f.id), /reconciliation/);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'pending');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='later'").get().current, 0);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_consent_audit WHERE action='revoke'").get().n, 1);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 1);
    f.clearFailure();
    const retry = await f.make().replayAsync(f.id);
    assert.equal(retry.status, 'already-applied');
    assert.equal(retry.httpAcknowledgementPermitted, false);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'applied');
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_consent_audit WHERE action='revoke'").get().n, 1);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 1);
  } finally { f.close(); }
});

test('unjournalled new consent after a partial replay blocks automatic recovery', async () => {
  const f = fixture('unsubscribe', 'before-spool', 'scoped-existing');
  try {
    await assert.rejects(f.make().replayAsync(f.id), /reconciliation/);
    // Model a writer that bypasses the experimental main journal. Its write is
    // not prevented here; the next checkpoint must detect the changed state.
    f.mainDb.exec("DELETE FROM suppressions; UPDATE contacts SET status='subscribed'; INSERT INTO intake_subscription_epochs VALUES('t','c','after-partial','purpose',1)");
    f.clearFailure();
    await assert.rejects(f.make().replayAsync(f.id), /reconciliation/);
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='after-partial'").get().current, 1);
    assert.equal(f.mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status, 'subscribed');
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'pending');
  } finally { f.close(); }
});

test('invalid SNS signature commits quarantine without any main effect', async () => {
  const f = fixture('sns');
  try {
    const result = await f.make(async () => { throw new InvalidSnsMessageError('invalid signature'); }).replayAsync(f.id);
    assert.deepEqual(result, { status: 'quarantine', clean: false, httpAcknowledgementPermitted: false });
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'quarantine');
    assert.equal(f.spoolDb.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 1);
  } finally { f.close(); }
});

test('temporary SNS verifier outage defers without consuming journal and later recovers', async () => {
  const f = fixture('sns');
  try {
    const unavailable = f.make(async () => { throw new Error('certificate unavailable'); });
    const deferred = await unavailable.replayAsync(f.id);
    assert.equal(deferred.status, 'deferred');
    assert.equal(deferred.reason, 'verifier_unavailable');
    assert.equal(f.states.main.position, '0');
    assert.equal(f.states.spool.position, '0');
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'pending');
    assert.equal((await f.make().replayAsync(f.id)).status, 'applied');
  } finally { f.close(); }
});

test('replay rejects a lock that returns before its retained callback', async () => {
  for (const kind of ['unsubscribe', 'sns']) {
    const f = fixture(kind);
    let callback;
    try {
      await assert.rejects(f.make(undefined, (_id, fn) => { callback = fn; }).replayAsync(f.id), /reconciliation/);
      await assert.rejects(callback({ assertHeld: () => true }), /reconciliation/);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 0);
    } finally { f.close(); }
  }
});

test('ambiguous external reservation cannot be retried without authority reconciliation', async () => {
  for (const kind of ['unsubscribe', 'sns']) {
    const f = fixture(kind, 'spool-reserve');
    try {
      await assert.rejects(f.make().replayAsync(f.id), /reconciliation/);
      assert.equal(f.states.spool.state, 'PREPARED');
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 1);
      f.clearFailure();
      await assert.rejects(f.make().replayAsync(f.id), /reconciliation/);
      assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(f.id).state, 'pending');
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 1);
    } finally { f.close(); }
  }
});

test('SNS verifier success requires undefined after awaiting verification', async () => {
  const f = fixture('sns');
  try {
    const result = await f.make(async () => { await Promise.resolve(); return true; }).replayAsync(f.id);
    assert.equal(result.status, 'quarantine');
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
  } finally { f.close(); }
});
