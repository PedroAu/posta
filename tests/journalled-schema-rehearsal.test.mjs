import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyUp, captureProtectedState, loadMigrations } from '../server/migrations/runner.mjs';
import { activateMaintenance } from '../server/maintenance.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';

const savedEnv = Object.fromEntries(['SEND_ENABLED','TEST_SEND_ENABLED','NODE_ENV'].map(key => [key,process.env[key]]));
test.before(() => { process.env.SEND_ENABLED='false'; process.env.TEST_SEND_ENABLED='false'; process.env.NODE_ENV='test'; });
test.after(() => { for (const [key,value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key]=value; } });

async function fixture(t, { failConfirmation = false, loseFenceAfterIndex = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'posta-schema-rehearsal-'));
  const path = join(dir, 'fixture.sqlite');
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive:true, force:true }); });
  db.exec(readFileSync('tests/fixtures/legacy-v0.sql', 'utf8'));
  const migrations = await loadMigrations(), env = { SEND_ENABLED:'false', TEST_SEND_ENABLED:'false' };
  applyUp({ db, databasePath:path, migrations:migrations.filter(item => item.id <= '0008'), backupDirectory:join(dir,'backup'), env });
  assert.equal(activateMaintenance(db, 'fixture').drained, true);
  db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
  const identity = { installationId:'fixture', storeId:'main', generationId:'g', epochId:'e', policyVersion:'p' };
  const fenceState = { loseFenceAfterIndex };
  const opts = { db, ...identity, integrityKey:Buffer.alloc(32,7), assertFence:()=> !fenceState.loseFenceAfterIndex || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='suppression_tenant_email_nocase'").get(), maxRows:10000, maxBytes:5000000 };
  db.exec('BEGIN'); const snapshot = computeMainCommitment(opts).commitment; db.exec('ROLLBACK');
  const genesis = { position:'0', version:'0', commitment:'a'.repeat(64), snapshot };
  db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position,genesis.version,genesis.commitment,genesis.snapshot);
  const state = { state:'CONFIRMED', version:'0', position:'0', commitment:genesis.commitment, reservations:0, failConfirmation };
  const authority = {
    async reserve(request) {
      state.reservations++;
      if (state.state !== 'CONFIRMED' || state.version !== request.expectedVersion || state.position !== request.previousPosition || state.commitment !== request.previousCommitment) return { transport:'UNKNOWN' };
      Object.assign(state,{ state:'PREPARED', operationId:request.operationId, operation:{ ...request }, outcome:'PREPARED' }); return { transport:'RESPONSE_RECEIVED' };
    },
    async confirm(request) {
      if (state.failConfirmation === true || state.state !== 'PREPARED' || state.operationId !== request.operationId) return { transport:'UNKNOWN' };
      Object.assign(state,{ state:'CONFIRMED', outcome:'CONFIRMED', version:(BigInt(request.expectedVersion)+2n).toString(), position:request.position, commitment:request.nextCommitment });
      return { transport:state.failConfirmation === 'after' ? 'UNKNOWN' : 'RESPONSE_RECEIVED' };
    },
    async observe(request) {
      const pending = ['PREPARED','CANCELLING'].includes(state.state) && state.operationId === request.operationId;
      const completed = state.state === 'CONFIRMED' && state.position === request.position && state.commitment === request.nextCommitment && state.operationId === request.operationId;
      return { transport:'RESPONSE_RECEIVED', remoteState:pending ? state.state : completed ? state.outcome : 'UNCERTAIN' };
    },
    async discoverPrepared() { return { transport:'RESPONSE_RECEIVED', remoteState:state.state, operation:state.operation }; },
    async claimCancellation(request) {
      if (state.state !== 'PREPARED' || state.operationId !== request.operationId) return { transport:'UNKNOWN' };
      state.state = 'CANCELLING'; return { transport:'RESPONSE_RECEIVED' };
    },
    async finalizeCancellation(request) {
      if (state.state !== 'CANCELLING' || state.operationId !== request.operationId) return { transport:'UNKNOWN' };
      Object.assign(state,{ state:'CONFIRMED', outcome:'CANCELLED', version:(BigInt(request.expectedVersion)+2n).toString(), position:request.position, commitment:request.nextCommitment });
      return { transport:'RESPONSE_RECEIVED' };
    },
  };
  const executor = createAsyncCommitExecutor({ ...opts, authority, genesis, maxJournalEntries:20, resourceKind:'main' });
  t.after(() => executor.close());
  return { get db() { return db; }, executor, state, fenceState, genesis, reopenRecovery() {
    executor.close(); db.close(); db = new DatabaseSync(path);
    return createAsyncCommitExecutor({ ...opts, db, authority, genesis, maxJournalEntries:20, resourceKind:'main' });
  } };
}

test('local rehearsal journals schema and ledger together under simulated authority', async t => {
  const f = await fixture(t), before = captureProtectedState(f.db).sha256;
  await assert.rejects(f.executor.run({ db:f.db, phase:'schema-0009' }, () => true));
  assert.equal(f.state.reservations,0);
  const result = await f.executor.rehearseSchema0009();
  assert.deepEqual(result.value, { schemaVersion:'0009', backupVerified:false, migrationAuthorized:false });
  assert.equal(result.confirmed,true);
  assert.equal(result.httpAcknowledgementPermitted,false);
  assert.equal(f.state.position,'1');
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE id='0009'").get().n,1);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='suppression_tenant_email_nocase'").get().n,1);
  assert.equal(f.db.prepare("SELECT operation_type FROM posta_freshness_log WHERE position='1'").get().operation_type,'schema');
  assert.notEqual(f.db.prepare('SELECT snapshot FROM posta_freshness_head').get().snapshot,f.genesis.snapshot);
  assert.equal(captureProtectedState(f.db).sha256,before);
});

test('candidate 0010 journals the trigger and history after the 0009 transition', async t => {
  const f=await fixture(t), before=captureProtectedState(f.db).sha256;
  await f.executor.rehearseSchema0009();
  await assert.rejects(f.executor.run({ db:f.db,phase:'schema-0010' },()=>true));
  const result=await f.executor.rehearseCandidate0010();
  assert.deepEqual(result.value,{schemaVersion:'0010',backupVerified:false,migrationAuthorized:false});
  assert.equal(result.confirmed,true);
  assert.equal(result.httpAcknowledgementPermitted,false);
  assert.equal(f.db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='trigger' AND name='intake_job_consent_suppression_nocase'").get().n,1);
  assert.equal(f.db.prepare("SELECT count(*) n FROM schema_migrations WHERE id='0010'").get().n,1);
  assert.equal(f.db.prepare("SELECT count(*) n FROM posta_freshness_log WHERE operation_type='schema'").get().n,2);
  assert.equal(captureProtectedState(f.db).sha256,before);
});

test('candidate 0010 recovers a committed transition after an unknown confirmation', async t => {
  const f=await fixture(t);
  await f.executor.rehearseSchema0009();
  f.state.failConfirmation=true;
  await assert.rejects(f.executor.rehearseCandidate0010(),/uncertain/);
  assert.equal(f.db.prepare("SELECT count(*) n FROM schema_migrations WHERE id='0010'").get().n,1);
  assert.equal(f.state.state,'PREPARED');
  f.state.failConfirmation=false;
  const recovery=f.reopenRecovery();
  try {
    const result=await recovery.reconcileCommitted();
    assert.equal(result.reconciled,true);
    assert.equal(result.httpAcknowledgementPermitted,false);
    assert.equal(f.db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='intake_job_consent_suppression_nocase'").get().n,1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM schema_migrations WHERE id='0010'").get().n,1);
    assert.equal(f.db.prepare("SELECT count(*) n FROM posta_freshness_log WHERE operation_type='schema'").get().n,2);
  } finally { recovery.close(); }
});

test('lost confirmation retains committed schema as uncertain and prevents automatic retry', async t => {
  const f = await fixture(t,{ failConfirmation:true });
  await assert.rejects(f.executor.rehearseSchema0009(), /uncertain/);
  assert.equal(f.executor.status().uncertain,true);
  assert.equal(f.state.state,'PREPARED');
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE id='0009'").get().n,1);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='suppression_tenant_email_nocase'").get().n,1);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log WHERE operation_type='schema'").get().n,1);
  await assert.rejects(f.executor.rehearseSchema0009());
});

for (const failure of [true, 'after']) test(`reopened executor reconciles a committed schema when confirmation is lost ${failure}`, async t => {
  const f = await fixture(t,{ failConfirmation:failure });
  await assert.rejects(f.executor.rehearseSchema0009(), /uncertain/);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE id='0009'").get().n,1);
  const oldHead = f.db.prepare('SELECT * FROM posta_freshness_head').get();
  f.state.failConfirmation = false;
  const recovery = f.reopenRecovery();
  try {
    const result = await recovery.reconcileCommitted();
    assert.equal(result.reconciled,true);
    assert.equal(result.clean,false);
    assert.equal(result.httpAcknowledgementPermitted,false);
    assert.equal(f.state.state,'CONFIRMED');
    assert.deepEqual(f.db.prepare('SELECT * FROM posta_freshness_head').get(),oldHead);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log WHERE operation_type='schema'").get().n,1);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE id='0009'").get().n,1);
    assert.equal(recovery.status().uncertain,true);
  } finally { recovery.close(); }
});

test('lost fence after index creation rolls back both schema and ledger', async t => {
  const f = await fixture(t,{ loseFenceAfterIndex:true });
  await assert.rejects(f.executor.rehearseSchema0009(), /uncertain/);
  assert.equal(f.executor.status().uncertain,true);
  assert.equal(f.state.state,'PREPARED');
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE id='0009'").get().n,0);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='suppression_tenant_email_nocase'").get().n,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n,0);
});

test('reopened recovery cancels a reservation after schema rollback before a fresh retry', async t => {
  const f = await fixture(t,{ loseFenceAfterIndex:true });
  await assert.rejects(f.executor.rehearseSchema0009(), /uncertain/);
  assert.equal(f.state.state,'PREPARED');
  const recovery = f.reopenRecovery();
  try {
    const result = await recovery.reconcileUncommitted();
    assert.equal(result.reconciled,true);
    assert.equal(result.clean,false);
    assert.equal(result.httpAcknowledgementPermitted,false);
    assert.equal(f.state.outcome,'CANCELLED');
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log WHERE operation_type='cancel-schema'").get().n,1);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE id='0009'").get().n,0);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='suppression_tenant_email_nocase'").get().n,0);
    await assert.rejects(recovery.rehearseSchema0009());
  } finally { recovery.close(); }
  f.fenceState.loseFenceAfterIndex = false;
  const retry = f.reopenRecovery();
  try {
    assert.equal((await retry.rehearseSchema0009()).confirmed,true);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log WHERE operation_type='schema'").get().n,1);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM posta_freshness_log WHERE operation_type='cancel-schema'").get().n,1);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE id='0009'").get().n,1);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='suppression_tenant_email_nocase'").get().n,1);
  } finally { retry.close(); }
});

test('schema rehearsal refuses production or enabled send gates before reservation', async t => {
  const f = await fixture(t);
  try {
    process.env.SEND_ENABLED='true';
    await assert.rejects(f.executor.rehearseSchema0009(), /unavailable/);
    await assert.rejects(f.executor.rehearseCandidate0010(), /unavailable/);
    process.env.SEND_ENABLED='false'; process.env.NODE_ENV='production';
    await assert.rejects(f.executor.rehearseSchema0009(), /unavailable/);
    await assert.rejects(f.executor.rehearseCandidate0010(), /unavailable/);
    assert.equal(f.state.reservations,0);
  } finally { process.env.SEND_ENABLED='false'; process.env.NODE_ENV='test'; }
});
