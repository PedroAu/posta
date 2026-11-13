import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { privateIntakeFixture } from './helpers/private-intake-fixture.mjs';
import { createExperimentalOwnedCoordinator } from '../server/intake/experimental-owned-coordinator.mjs';

const confirmation = { transport: 'RESPONSE_RECEIVED', clean: false, admission: false, ack: false };
const mediator = Object.fromEntries(['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].map(name => [name, async () => confirmation]));
const options = fixture => ({ spoolOptions: fixture.spoolOptions, withGlobalLock: fixture.withGlobalLock,
  resolveToken: () => ({ deliveryId: 'x', reference: Buffer.from('x') }), verifySns: async () => {},
  policy: { allowCurrent: true, allowHistorical: false }, batchSize: 2,
  topicArn: 'arn:aws:sns:us-east-2:123456789012:fixture', region: 'us-east-2',
  receive: async () => ({ Messages: [] }), closeReceiveAndWait: async () => ({ closed: true, uncertain: false, clean: false, deletePermitted: false }),
  mediator, onFailure() {}, idleDelayMs: 10000, maxRecoveryPasses: 2,
  mainExecutorOptions: { authority: { async reserve() {}, async confirm() {}, async observe() {} }, assertFence: () => true,
    installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 9),
    genesis: { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: 'b'.repeat(64) }, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100, resourceKind: 'main', requireScopedGuard: true } });

test('owned root opens private main database and completes shutdown', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'owned-main.sqlite');
  new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o600);
  let root;
  try {
    await f.coordinator.close();
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath });
    await root.start();
    assert.equal(root.status().ownedDatabaseClosed, false);
    assert.equal((await root.stop()).stopped, true);
    assert.equal(root.status().ownedDatabaseClosed, true);
    assert.throws(() => root.submitUnsubscribe('x'), /unavailable/);
    const reopened = new DatabaseSync(mainPath); reopened.close();
  } finally { await root?.stop(); await f.close(); }
});

test('owned root refuses missing or non-private main database', async () => {
  const f = privateIntakeFixture({ ordered: true });
  const mainPath = join(f.spoolPath, '..', 'missing-main.sqlite');
  try {
    await assert.rejects(createExperimentalOwnedCoordinator({ ...options(f), mainPath }));
    assert.equal(existsSync(mainPath), false);
    assert.throws(() => new DatabaseSync(`${pathToFileURL(mainPath).href}?mode=rw`));
    assert.equal(existsSync(mainPath), false);
    new DatabaseSync(mainPath).close(); chmodSync(mainPath, 0o644);
    await assert.rejects(createExperimentalOwnedCoordinator({ ...options(f), mainPath }), /unavailable/);
  } finally { await f.close(); }
});

test('owned root replays a persisted unsubscribe into its private main connection', async () => {
  const reference = { version: 2, installationId: 'i', tenantId: 't', jobId: 'j', contactId: 'c', email: 'person@example.invalid', subscriptionEpochId: 'epoch', purposeId: 'purpose', consentSnapshot: [{ epochId: 'epoch', purposeId: 'purpose', active: true }] };
  const f = privateIntakeFixture({ ordered: true, resolveToken: () => ({ deliveryId: 'delivery', reference: Buffer.from(JSON.stringify(reference)) }) });
  const mainPath = join(f.spoolPath, '..', 'replay-main.sqlite');
  let root, main = new DatabaseSync(mainPath), received;
  const gotPoll = new Promise(resolve => { received = resolve; });
  try {
    await f.coordinator.submitUnsubscribe('fixture-secret-token');
    await f.coordinator.close();
    main.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT,mode TEXT,provider_id TEXT);
      CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER);
      CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email));
      CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id));
      CREATE TABLE intake_replay_effects(installation TEXT,tenant TEXT,epoch_id TEXT,purpose_id TEXT,PRIMARY KEY(installation,tenant,epoch_id,purpose_id));
      CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT,PRIMARY KEY(installation,intent_id));
      CREATE TABLE job_feedback(job TEXT PRIMARY KEY,status TEXT,created TEXT);
      CREATE TABLE provider_events(id TEXT PRIMARY KEY,provider_id TEXT,type TEXT,created TEXT);
      CREATE TABLE sns_event_identities(topic_arn TEXT,message_id TEXT,digest_version INTEGER,digest BLOB,mapping_digest BLOB,PRIMARY KEY(topic_arn,message_id));
      CREATE TABLE intake_job_consent(job TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,created TEXT);
      CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT);
      INSERT INTO jobs VALUES('j','t','c','person@example.invalid','queued','ses','provider');
      INSERT INTO contacts VALUES('c','t','person@example.invalid','subscribed',1);
      INSERT INTO intake_subscription_epochs VALUES('t','c','epoch','purpose',1);
      INSERT INTO intake_job_consent VALUES('j','t','c','epoch','purpose','fixture');`);
    main.exec(FRESHNESS_JOURNAL_SCHEMA.head); main.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    const identity = { ...f.identity, storeId: 'main' };
    const common = { integrityKey: f.integrityKey, assertFence: () => true, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 100 };
    main.exec('BEGIN');
    const snapshot = computeMainCommitment({ db: main, ...identity, ...common });
    main.exec('ROLLBACK');
    const genesis = { position: '0', version: '0', commitment: 'b'.repeat(64), snapshot: snapshot.commitment };
    main.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
    main.close(); main = undefined; chmodSync(mainPath, 0o600);
    const state = { state: 'CONFIRMED', version: '0', position: '0', commitment: genesis.commitment };
    const authority = {
      async reserve(r) { if (state.state !== 'CONFIRMED' || state.version !== r.expectedVersion || state.position !== r.previousPosition || state.commitment !== r.previousCommitment) return { transport: 'UNKNOWN' }; Object.assign(state, { state: 'PREPARED', operationId: r.operationId }); return { transport: 'RESPONSE_RECEIVED' }; },
      async confirm(r) { if (state.state !== 'PREPARED' || state.operationId !== r.operationId) return { transport: 'UNKNOWN' }; Object.assign(state, { state: 'CONFIRMED', version: (BigInt(r.expectedVersion) + 2n).toString(), position: r.position, commitment: r.nextCommitment }); return { transport: 'RESPONSE_RECEIVED' }; },
      async observe(r) { return { transport: 'RESPONSE_RECEIVED', remoteState: state.state === 'PREPARED' && state.operationId === r.operationId ? 'PREPARED' : state.state === 'CONFIRMED' && state.commitment === r.nextCommitment ? 'CONFIRMED' : 'UNCERTAIN' }; },
    };
    root = await createExperimentalOwnedCoordinator({ ...options(f), mainPath,
      mainExecutorOptions: { ...identity, ...common, authority, genesis, resourceKind: 'main', requireScopedGuard: true },
      receive: async () => { received(); return { Messages: [] }; } });
    await root.start(); await gotPoll; await root.stop();
    const read = new DatabaseSync(mainPath, { readOnly: true });
    try { assert.equal(read.prepare('SELECT status FROM contacts').get().status, 'unsubscribed'); assert.equal(read.prepare('SELECT count(*) n FROM intake_replay_applied').get().n, 1); }
    finally { read.close(); }
  } finally { await root?.stop(); main?.close(); await f.close(); }
});
