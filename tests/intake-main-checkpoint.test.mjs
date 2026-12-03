import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeMainCommitment, computeMainCommitmentAsync } from '../server/intake/main-checkpoint.mjs';
import { assertBoundMainRunner, createAsyncCommitExecutor, runMainExecutorWithGuard, FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { CURRENT_SCHEMA_SQL } from '../server/migrations/0001-current-schema.mjs';
import { APPROVAL_SCHEMA_SQL } from '../server/migrations/0002-campaign-approval.mjs';
import { SNS_IDENTITY_SCHEMA_SQL } from '../server/migrations/0003-sns-event-identity.mjs';
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from '../server/migrations/0004-maintenance-attribution.mjs';
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from '../server/migrations/0005-campaign-schedule-intents.mjs';
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from '../server/migrations/0006-schedule-operation-reconciliation.mjs';
import { QUEUE_RECONCILIATION_SCHEMA_SQL } from '../server/migrations/0007-queue-reconciliation.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL } from '../server/consent-ledger.mjs';
import { SUPPRESSION_LOOKUP_SQL } from '../server/migrations/0009-suppression-lookup.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs(id TEXT,tenant TEXT,email TEXT,status TEXT);
    CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT);
    CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT, UNIQUE(tenant,email));
    CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT);
    CREATE TABLE extra(value);
  `);
  db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
  db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
  const identity = { installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p' };
  const opts = { db, ...identity, integrityKey: Buffer.alloc(32, 3), assertFence: () => true, maxRows: 1000, maxBytes: 100000 };
  const snapshot = () => { db.exec('BEGIN'); try { return computeMainCommitment(opts); } finally { db.exec('ROLLBACK'); } };
  const genesis = { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: snapshot().commitment };
  db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position,genesis.version,genesis.commitment,genesis.snapshot);
  return { db, identity, opts, genesis, snapshot };
}

test('main commitment covers schema and typed exact row bytes, while excluding journal rows', () => {
  const f = fixture();
  try {
    const base = f.snapshot();
    assert.equal(base.clean, false);
    f.db.exec("INSERT INTO extra VALUES(CAST(X'610062' AS TEXT))");
    const nul = f.snapshot();
    assert.notEqual(nul.commitment, base.commitment);
    f.db.exec("UPDATE extra SET value=X'610062'");
    assert.notEqual(f.snapshot().commitment, nul.commitment);
    f.db.exec("UPDATE extra SET value=CAST(X'80' AS TEXT)");
    const invalidUtf8 = f.snapshot();
    f.db.exec("UPDATE extra SET value=CAST(X'81' AS TEXT)");
    assert.notEqual(f.snapshot().commitment, invalidUtf8.commitment);
    const beforeJournal = f.snapshot();
    f.db.exec("UPDATE posta_freshness_head SET position='9'");
    assert.equal(f.snapshot().commitment, beforeJournal.commitment);
    f.db.exec('CREATE INDEX extra_index ON extra(value)');
    assert.notEqual(f.snapshot().commitment, beforeJournal.commitment);
  } finally { f.db.close(); }
});

test('main commitment fails closed on unsupported values, temporary objects, fence and caps', () => {
  const f = fixture();
  try {
    assert.throws(() => computeMainCommitment(f.opts));
    f.db.exec('INSERT INTO extra VALUES(1.5)');
    assert.throws(() => f.snapshot());
    f.db.exec('DELETE FROM extra');
    f.db.exec('CREATE TEMP TABLE hidden(x)');
    assert.throws(() => f.snapshot());
    f.db.exec('DROP TABLE temp.hidden');
    f.db.exec('BEGIN');
    try {
      assert.throws(() => computeMainCommitment({ ...f.opts, assertFence: () => false }));
      assert.throws(() => computeMainCommitment({ ...f.opts, maxBytes: 10 }));
    } finally { f.db.exec('ROLLBACK'); }
  } finally { f.db.close(); }
});

test('checkpoint includes virtual and stored generated columns and the complete current Posta schema', () => {
  const f=fixture();
  try {
    f.db.exec("CREATE TABLE generated(value TEXT NOT NULL, v TEXT GENERATED ALWAYS AS (value || '-v') VIRTUAL, s TEXT GENERATED ALWAYS AS (value || '-s') STORED)");
    f.db.exec("INSERT INTO generated(value) VALUES('before')");
    const before=f.snapshot().commitment;
    f.db.exec("UPDATE generated SET value='after'");
    assert.notEqual(f.snapshot().commitment,before);
    let hasFts = true;
    try { f.db.exec('CREATE VIRTUAL TABLE hidden_virtual USING fts5(content)'); }
    catch (error) { if (!/no such module: fts5/i.test(String(error))) throw error; hasFts = false; }
    if (hasFts) assert.throws(()=>f.snapshot());
  } finally { f.db.close(); }
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(CURRENT_SCHEMA_SQL+APPROVAL_SCHEMA_SQL+SNS_IDENTITY_SCHEMA_SQL+MAINTENANCE_ATTRIBUTION_SCHEMA_SQL+CAMPAIGN_SCHEDULE_SCHEMA_SQL+SCHEDULE_OPERATIONS_SCHEMA_SQL+QUEUE_RECONCILIATION_SCHEMA_SQL+CONSENT_LEDGER_SCHEMA_SQL+FRESHNESS_JOURNAL_SCHEMA.head+';'+FRESHNESS_JOURNAL_SCHEMA.log+';');
    const payload=JSON.stringify({content:{subject:'fixture'},settings:{sender:'fixture'},audience:{eligible:[]}});
    db.prepare('INSERT INTO campaign_revisions(id,tenant,campaign,created_by,created_at,version_hash,audience_hash,payload,window_start,window_end) VALUES(?,?,?,?,?,?,?,?,?,?)').run('revision','tenant','campaign','owner','2026-01-01T00:00:00.000Z','version','audience',payload,'2026-01-01T00:00:00.000Z','2026-12-01T00:00:00.000Z');
    db.exec('BEGIN IMMEDIATE');
    const options={db,installationId:'fixture',storeId:'main',generationId:'gen',epochId:'epoch',policyVersion:'v1',integrityKey:Buffer.alloc(32,9),assertFence:()=>true,maxRows:100000,maxBytes:50000000};
    const previous=computeMainCommitment(options);
    db.exec('ROLLBACK');
    db.exec(SUPPRESSION_LOOKUP_SQL);
    db.exec('BEGIN IMMEDIATE');
    const result=computeMainCommitment(options);
    assert.match(result.commitment,/^[a-f0-9]{64}$/); assert.equal(result.clean,false);
    assert.notEqual(result.commitment,previous.commitment);
    db.exec('ROLLBACK');
  } finally { if(db.isTransaction) db.exec('ROLLBACK'); db.close(); }
});

test('cooperative checkpoint preserves the exact commitment and yields while keeping its transaction', async () => {
  const f=fixture();
  try {
    const insert=f.db.prepare('INSERT INTO extra VALUES(?)');
    f.db.exec('BEGIN'); for(let i=0;i<700;i++) insert.run(`row-${i}`); f.db.exec('COMMIT');
    const expected=f.snapshot().commitment;
    f.db.exec('BEGIN IMMEDIATE');
    let yielded=false;
    setImmediate(()=>{ yielded=true; assert.equal(f.db.isTransaction,true); });
    const result=await computeMainCommitmentAsync(f.opts);
    assert.equal(yielded,true); assert.equal(result.commitment,expected); assert.equal(result.clean,false);
    assert.equal(f.db.isTransaction,true);
    f.db.exec('ROLLBACK');
  } finally { if(f.db.isTransaction) f.db.exec('ROLLBACK'); f.db.close(); }
});

test('cooperative checkpoint rejects lost fence after a yield without ending the caller transaction', async () => {
  const f=fixture();
  try {
    const insert=f.db.prepare('INSERT INTO extra VALUES(?)');
    f.db.exec('BEGIN'); for(let i=0;i<700;i++) insert.run(`row-${i}`); f.db.exec('COMMIT');
    f.db.exec('BEGIN IMMEDIATE');
    let held=true; setImmediate(()=>{ held=false; });
    await assert.rejects(computeMainCommitmentAsync({...f.opts,assertFence:()=>held}),/checkpoint unavailable/);
    assert.equal(f.db.isTransaction,true);
    f.db.exec('ROLLBACK');
  } finally { if(f.db.isTransaction) f.db.exec('ROLLBACK'); f.db.close(); }
});

test('an accidentally asynchronous rejecting fence fails closed without an unhandled rejection', async () => {
  const f=fixture();
  try {
    f.db.exec('BEGIN IMMEDIATE');
    assert.throws(()=>computeMainCommitment({...f.opts,assertFence:()=>Promise.reject(new Error('invalid async fence'))}),/checkpoint unavailable/);
    await assert.rejects(computeMainCommitmentAsync({...f.opts,assertFence:()=>Promise.reject(new Error('invalid async fence'))}),/checkpoint unavailable/);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.db.isTransaction,true);
    f.db.exec('ROLLBACK');
  } finally { if(f.db.isTransaction) f.db.exec('ROLLBACK'); f.db.close(); }
});

test('executor never reserves externally when its fence returns a rejecting promise', async () => {
  const f=fixture(); let reserves=0;
  const authority={async reserve(){reserves++;return {transport:'RESPONSE_RECEIVED'};},async confirm(){throw new Error('unexpected confirmation');},async observe(){throw new Error('unexpected observation');}};
  const executor=createAsyncCommitExecutor({...f.opts,assertFence:()=>Promise.reject(new Error('invalid async fence')),authority,genesis:f.genesis,maxJournalEntries:10,resourceKind:'main'});
  try {
    await assert.rejects(executor.run({db:f.db,phase:'replay-main'},()=>{}));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reserves,0); assert.equal(f.db.isTransaction,false);
    assert.equal(executor.status().uncertain,true); assert.equal(executor.status().httpAcknowledgementPermitted,false);
  } finally {executor.close();f.db.close();}
});

test('cooperative checkpoint keeps another SQLite writer out while yielding', async () => {
  const dir=mkdtempSync(join(tmpdir(),'posta-checkpoint-lock-')); const path=join(dir,'main.sqlite');
  const db=new DatabaseSync(path); const other=new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE jobs(id TEXT); CREATE TABLE contacts(id TEXT); CREATE TABLE suppressions(id TEXT); CREATE TABLE intake_replay_applied(id TEXT); CREATE TABLE extra(value TEXT)');
    const insert=db.prepare('INSERT INTO extra VALUES(?)');
    db.exec('BEGIN'); for(let i=0;i<700;i++) insert.run(`row-${i}`); db.exec('COMMIT');
    db.exec('BEGIN IMMEDIATE');
    let blocked;
    setImmediate(()=>{ try { other.exec("INSERT INTO extra VALUES('intruder')"); } catch (error) { blocked=error; } });
    const result=await computeMainCommitmentAsync({db,installationId:'fixture',storeId:'main',generationId:'gen',epochId:'epoch',policyVersion:'v1',integrityKey:Buffer.alloc(32,9),assertFence:()=>true,maxRows:1000,maxBytes:100000});
    assert.match(String(blocked),/locked|busy/i); assert.equal(result.clean,false);
    assert.equal(db.prepare("SELECT count(*) AS n FROM extra WHERE value='intruder'").get().n,0);
    db.exec('ROLLBACK');
  } finally { if(db.isTransaction) db.exec('ROLLBACK'); other.close(); db.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('executor rolls back local effects if the fence is lost during cooperative post-write checkpoint', async () => {
  const f=fixture(); let held=true; let remote='CONFIRMED';
  try {
    const insert=f.db.prepare('INSERT INTO extra VALUES(?)');
    f.db.exec('BEGIN'); for(let i=0;i<700;i++) insert.run(`row-${i}`); f.db.exec('COMMIT');
    const snapshot=f.snapshot().commitment;
    f.db.prepare('UPDATE posta_freshness_head SET snapshot=?').run(snapshot);
    const genesis={...f.genesis,snapshot};
    const authority={
      async reserve(){ remote='PREPARED'; return {transport:'RESPONSE_RECEIVED'}; },
      async confirm(){ throw new Error('confirmation must not run'); },
      async observe(){ throw new Error('observation must not run'); },
    };
    const executor=createAsyncCommitExecutor({...f.opts,assertFence:()=>held,authority,genesis,maxJournalEntries:10,resourceKind:'main'});
    try {
      await assert.rejects(executor.run({db:f.db,phase:'replay-main'},view=>{
        view.prepare('INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)').run('t','a@example.invalid','now');
        setImmediate(()=>{held=false;});
      }),/external commit uncertain/);
      assert.equal(remote,'PREPARED');
      assert.equal(f.db.prepare('SELECT count(*) n FROM suppressions').get().n,0);
      assert.equal(f.db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,0);
      assert.equal(executor.status().httpAcknowledgementPermitted,false);
    } finally { executor.close(); }
  } finally { if(f.db.isTransaction) f.db.exec('ROLLBACK'); f.db.close(); }
});

test('executor does not roll back a replacement transaction when ownership is lost during a yield', async () => {
  const f=fixture();
  const authority={
    async reserve(){ throw new Error('reservation must not run'); },
    async confirm(){ throw new Error('confirmation must not run'); },
    async observe(){ throw new Error('observation must not run'); },
  };
  const executor=createAsyncCommitExecutor({...f.opts,authority,genesis:f.genesis,maxJournalEntries:10,resourceKind:'main'});
  try {
    const pending=executor.run({db:f.db,phase:'replay-main'},()=>{});
    assert.equal(f.db.isTransaction,true);
    // Simulate a broken ownership boundary between cooperative slices.
    f.db.exec('ROLLBACK; BEGIN IMMEDIATE');
    f.db.prepare('INSERT INTO extra VALUES(?)').run('foreign-transaction');
    await assert.rejects(pending);
    assert.equal(f.db.isTransaction,true);
    assert.equal(f.db.prepare("SELECT count(*) n FROM extra WHERE value='foreign-transaction'").get().n,1);
    f.db.exec('COMMIT');
    assert.equal(f.db.prepare("SELECT count(*) n FROM extra WHERE value='foreign-transaction'").get().n,1);
  } finally { executor.close(); if(f.db.isTransaction) f.db.exec('ROLLBACK'); f.db.close(); }
});

test('executor does not commit or roll back a replacement transaction during a post-write checkpoint', async () => {
  const f=fixture(); let injected; let remote='CONFIRMED';
  try {
    const insert=f.db.prepare('INSERT INTO extra VALUES(?)');
    f.db.exec('BEGIN'); for(let i=0;i<700;i++) insert.run(`row-${i}`); f.db.exec('COMMIT');
    const snapshot=f.snapshot().commitment;
    f.db.prepare('UPDATE posta_freshness_head SET snapshot=?').run(snapshot);
    const authority={
      async reserve(){remote='PREPARED';return {transport:'RESPONSE_RECEIVED'};},
      async confirm(){throw new Error('confirmation must not run');},
      async observe(){return {transport:'RESPONSE_RECEIVED',remoteState:'PREPARED'};},
    };
    const executor=createAsyncCommitExecutor({...f.opts,authority,genesis:{...f.genesis,snapshot},maxJournalEntries:10,resourceKind:'main'});
    try {
      await assert.rejects(executor.run({db:f.db,phase:'replay-main'},view=>{
        view.prepare('INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)').run('t','a@example.invalid','now');
        setImmediate(()=>{try {f.db.exec('ROLLBACK; BEGIN IMMEDIATE'); f.db.prepare('INSERT INTO extra VALUES(?)').run('foreign-after-write');} catch(error) {injected=error;} });
      }));
      assert.equal(injected,undefined); assert.equal(remote,'PREPARED');
      assert.equal(f.db.isTransaction,true);
      assert.equal(f.db.prepare("SELECT count(*) n FROM extra WHERE value='foreign-after-write'").get().n,1);
      assert.equal(f.db.prepare('SELECT count(*) n FROM suppressions').get().n,0);
      f.db.exec('COMMIT');
      assert.equal(f.db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n,0);
    } finally { executor.close(); }
  } finally { if(f.db.isTransaction) f.db.exec('ROLLBACK'); f.db.close(); }
});

test('main recovery preserves a foreign transaction opened during an authority await', async () => {
  const f=fixture();
  const initialAuthority={async reserve(){return {transport:'RESPONSE_RECEIVED'};},async confirm(){return {transport:'RESPONSE_RECEIVED'};},async observe(request){return {transport:'RESPONSE_RECEIVED',remoteState:request.nextCommitment === undefined ? 'PREPARED' : 'CONFIRMED'};}};
  try {
    const writer=createAsyncCommitExecutor({...f.opts,authority:initialAuthority,genesis:f.genesis,maxJournalEntries:10,resourceKind:'main'});
    await writer.run({db:f.db,phase:'replay-main'},view=>view.prepare('INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)').run('t','fixture@example.invalid','now'));
    writer.close();
    const authority={...initialAuthority,async observe(){assert.equal(f.db.isTransaction,false);f.db.exec('BEGIN IMMEDIATE');f.db.prepare('INSERT INTO extra VALUES(?)').run('foreign-during-recovery');return {transport:'RESPONSE_RECEIVED',remoteState:'CONFIRMED'};}};
    const recovery=createAsyncCommitExecutor({...f.opts,authority,genesis:f.genesis,maxJournalEntries:10,resourceKind:'main'});
    try {
      await assert.rejects(recovery.reconcileCommitted(),/external recovery uncertain/);
      assert.equal(f.db.isTransaction,true);
      assert.equal(f.db.prepare("SELECT count(*) n FROM extra WHERE value='foreign-during-recovery'").get().n,1);
      f.db.exec('COMMIT');
    } finally { recovery.close(); }
  } finally { if(f.db.isTransaction) f.db.exec('ROLLBACK'); f.db.close(); }
});

test('main executor journals domain changes before confirmation and reports uncertain committed work', async () => {
  const f = fixture();
  let state = 'CONFIRMED';
  const authority = {
    async reserve() { assert.equal(state, 'CONFIRMED'); state = 'PREPARED'; return { transport: 'RESPONSE_RECEIVED' }; },
    async confirm() { assert.equal(state, 'PREPARED'); assert.equal(f.db.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 1); assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 1); return { transport: 'UNKNOWN' }; },
    async observe() { return { transport: 'RESPONSE_RECEIVED', remoteState: 'PREPARED' }; },
  };
  const executor = createAsyncCommitExecutor({ ...f.opts, ...f.identity, authority, genesis: f.genesis, maxJournalEntries: 10, resourceKind: 'main' });
  try {
    await assert.rejects(executor.run({ db: f.db, phase: 'replay-main' }, view => {
      view.prepare('INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)').run('t', 'a@example.invalid', 'now');
      view.prepare('INSERT INTO intake_replay_applied(installation,intent_id,payload_digest,applied_at) VALUES(?,?,?,?)').run('i', 'intent', Buffer.alloc(32), 'now');
    }));
    assert.equal(state, 'PREPARED');
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 1);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 1);
    assert.equal(executor.status().uncertain, true);
    assert.equal(executor.status().httpAcknowledgementPermitted, false);
  } finally { executor.close(); f.db.close(); }
});

test('bound main executor stops before writing when its scoped global guard is lost during reservation', async () => {
  const f = fixture();
  let held = true, reservations = 0, observations = 0;
  const authority = {
    async reserve() { reservations++; held = false; return { transport: 'RESPONSE_RECEIVED' }; },
    async confirm() { throw new Error('unexpected confirmation'); },
    async observe() { observations++; return { transport: 'RESPONSE_RECEIVED', remoteState: 'PREPARED' }; },
  };
  const executor = createAsyncCommitExecutor({ ...f.opts, authority, genesis: f.genesis, maxJournalEntries: 10, resourceKind: 'main', requireScopedGuard: true });
  try {
    assert.throws(() => runMainExecutorWithGuard((...args) => executor.run(...args), () => true, { db: f.db, phase: 'replay-main' }, () => {}), /unavailable/);
    assert.equal(reservations, 0);
    await assert.rejects(runMainExecutorWithGuard(executor.run, () => held, { db: f.db, phase: 'replay-main' }, view => {
      view.prepare('INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)').run('t', 'a@example.invalid', 'now');
    }), /uncertain/);
    assert.equal(reservations, 1);
    assert.equal(observations, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 0);
    assert.equal(executor.status().uncertain, true);
  } finally { executor.close(); f.db.close(); }
});

test('strict main executor refuses its raw runner without a scoped guard', async () => {
  const f = fixture();
  let reservations = 0;
  const authority = { async reserve() { reservations++; }, async confirm() {}, async observe() {} };
  let executor = createAsyncCommitExecutor({ ...f.opts, authority, genesis: f.genesis, maxJournalEntries: 10, resourceKind: 'main', requireScopedGuard: true });
  try {
    await assert.rejects(executor.run({ db: f.db, phase: 'replay-main' }, () => {}), /uncertain/);
    assert.equal(reservations, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 0);
    assert.equal(executor.status().uncertain, true);
    executor.close();
    executor = createAsyncCommitExecutor({ ...f.opts, authority, genesis: f.genesis, maxJournalEntries: 10, resourceKind: 'main', requireScopedGuard: true });
    await assert.rejects(executor.reconcileCommitted(), /uncertain/);
    assert.equal(reservations, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 0);
  } finally { executor.close(); f.db.close(); }
});

test('bound runner preflight rejects a different database, a wrapper and a closed executor', () => {
  const f = fixture();
  const other = new DatabaseSync(':memory:');
  const authority = { async reserve() {}, async confirm() {}, async observe() {} };
  const executor = createAsyncCommitExecutor({ ...f.opts, authority, genesis: f.genesis, maxJournalEntries: 10, resourceKind: 'main', requireScopedGuard: true });
  try {
    assert.equal(assertBoundMainRunner(executor.run, f.db, 'i', 'p', 'g', 'e', 'spool'), true);
    assert.throws(() => assertBoundMainRunner(executor.run, other, 'i', 'p', 'g', 'e', 'spool'), /unavailable/);
    assert.throws(() => assertBoundMainRunner(executor.run, f.db, 'other-installation', 'p', 'g', 'e', 'spool'), /unavailable/);
    assert.throws(() => assertBoundMainRunner(executor.run, f.db, 'i', 'other-policy', 'g', 'e', 'spool'), /unavailable/);
    assert.throws(() => assertBoundMainRunner((...args) => executor.run(...args), f.db, 'i', 'p', 'g', 'e', 'spool'), /unavailable/);
    executor.close();
    assert.throws(() => assertBoundMainRunner(executor.run, f.db, 'i', 'p', 'g', 'e', 'spool'), /unavailable/);
  } finally { executor.close(); other.close(); f.db.close(); }
});

test('failure inside the main transaction rolls back effect, marker and journal', async () => {
  const f = fixture();
  let state = 'CONFIRMED';
  const authority = {
    async reserve() { state = 'PREPARED'; return { transport: 'RESPONSE_RECEIVED' }; },
    async confirm() { throw new Error('must not confirm'); },
    async observe() { return { transport: 'RESPONSE_RECEIVED', remoteState: 'PREPARED' }; },
  };
  const executor = createAsyncCommitExecutor({ ...f.opts, authority, genesis: f.genesis, maxJournalEntries: 10, resourceKind: 'main' });
  try {
    await assert.rejects(executor.run({ db: f.db, phase: 'replay-main' }, view => {
      view.prepare('INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)').run('t', 'a@example.invalid', 'now');
      throw new Error('injected failure');
    }));
    assert.equal(state, 'PREPARED');
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 0);
    assert.equal(executor.status().uncertain, true);
  } finally { executor.close(); f.db.close(); }
});

test('main executor returns only after observing external confirmation', async () => {
  const f = fixture();
  const events = [];
  const authority = {
    async reserve() { events.push('prepare'); return { transport: 'RESPONSE_RECEIVED' }; },
    async confirm() { events.push('confirm'); assert.equal(f.db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n, 1); return { transport: 'RESPONSE_RECEIVED' }; },
    async observe(request) { const prepared = request.nextCommitment === undefined; events.push(prepared ? 'observe-prepared' : 'observe'); return { transport: 'RESPONSE_RECEIVED', remoteState: prepared ? 'PREPARED' : 'CONFIRMED' }; },
  };
  const executor = createAsyncCommitExecutor({ ...f.opts, authority, genesis: f.genesis, maxJournalEntries: 10, resourceKind: 'main' });
  try {
    const result = await executor.run({ db: f.db, phase: 'replay-main' }, view => {
      events.push('apply');
      view.prepare('INSERT OR IGNORE INTO suppressions(tenant,email,created) VALUES(?,?,?)').run('t', 'a@example.invalid', 'now');
      return 'applied';
    });
    assert.deepEqual(events, ['prepare', 'observe-prepared', 'apply', 'confirm', 'observe']);
    assert.deepEqual(result, { confirmed: true, value: 'applied', clean: false, httpAcknowledgementPermitted: false });
  } finally { executor.close(); f.db.close(); }
});
