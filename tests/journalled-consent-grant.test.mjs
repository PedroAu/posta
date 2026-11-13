import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { createAsyncCommitExecutor, runMainExecutorOperationWithGuard, FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { CURRENT_SCHEMA_SQL } from '../server/migrations/0001-current-schema.mjs';
import { APPROVAL_SCHEMA_SQL } from '../server/migrations/0002-campaign-approval.mjs';
import { SNS_IDENTITY_SCHEMA_SQL } from '../server/migrations/0003-sns-event-identity.mjs';
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from '../server/migrations/0004-maintenance-attribution.mjs';
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from '../server/migrations/0005-campaign-schedule-intents.mjs';
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from '../server/migrations/0006-schedule-operation-reconciliation.mjs';
import { QUEUE_RECONCILIATION_SCHEMA_SQL } from '../server/migrations/0007-queue-reconciliation.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL } from '../server/consent-ledger.mjs';
import { SUPPRESSION_LOOKUP_SQL } from '../server/migrations/0009-suppression-lookup.mjs';
import { CONSENT_SUPPRESSION_GUARD_SQL } from '../server/migrations/0010-consent-suppression-guard.mjs';

function fixture({ suppressed = false, failAudit = false, full = false, lostConfirmation = false, badEmail = false } = {}) {
  const db = new DatabaseSync(':memory:');
  if (full) {
    db.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL + SNS_IDENTITY_SCHEMA_SQL + MAINTENANCE_ATTRIBUTION_SCHEMA_SQL + CAMPAIGN_SCHEDULE_SCHEMA_SQL + SCHEDULE_OPERATIONS_SCHEMA_SQL + QUEUE_RECONCILIATION_SCHEMA_SQL + CONSENT_LEDGER_SCHEMA_SQL + SUPPRESSION_LOOKUP_SQL + CONSENT_SUPPRESSION_GUARD_SQL);
    db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('t', 'fixture', 0, '{}');
    db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('actor', 't', 'owner@example.invalid', 'Owner', 'hash');
    db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('c', 't', 'person@example.invalid', 'fixture', '', 'subscribed', 1, 'fixture', '2026-11-01T00:00:00.000Z');
  } else db.exec(`CREATE TABLE users(id TEXT,tenant TEXT);
    CREATE TABLE jobs(id TEXT);
    CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT);
    CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER);
    CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT);
    CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id));
    CREATE UNIQUE INDEX current_purpose ON intake_subscription_epochs(tenant,contact,purpose_id) WHERE current=1;
    CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT);
    INSERT INTO users VALUES('actor','t'); INSERT INTO contacts VALUES('c','t','person@example.invalid','subscribed',1);`);
  if (suppressed) db.exec("INSERT INTO suppressions VALUES('t','PERSON@example.invalid','fixture')");
  if (badEmail) db.prepare("UPDATE contacts SET email=CAST(? AS TEXT) WHERE id='c'").run(Buffer.concat([Buffer.from('person@example.invalid'), Buffer.from([0, 0x78])]));
  if (failAudit) db.exec("CREATE TRIGGER fail_grant BEFORE INSERT ON intake_consent_audit BEGIN SELECT RAISE(ABORT,'fixture'); END");
  db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};BEGIN`);
  const options = { db, installationId: 'i', storeId: 'main', generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 3), assertFence: () => true, maxRows: 10000, maxBytes: 5000000, maxJournalEntries: 10, resourceKind: 'main', requireScopedGuard: true };
  const snapshot = computeMainCommitment(options).commitment;
  db.exec('ROLLBACK');
  const genesis = { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot };
  db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
  const state = { ...genesis, state: 'CONFIRMED' };
  const authority = {
    async reserve(r) { if (state.state !== 'CONFIRMED' || state.version !== r.expectedVersion) return { transport: 'UNKNOWN' }; state.state = 'PREPARED'; state.operationId = r.operationId; return { transport: 'RESPONSE_RECEIVED' }; },
    async confirm(r) { if (state.state !== 'PREPARED' || state.operationId !== r.operationId) return { transport: 'UNKNOWN' }; Object.assign(state, { state: 'CONFIRMED', position: r.position, version: (BigInt(r.expectedVersion) + 2n).toString(), commitment: r.nextCommitment }); return { transport: lostConfirmation ? 'UNKNOWN' : 'RESPONSE_RECEIVED' }; },
    async observe(r) { return { transport: 'RESPONSE_RECEIVED', remoteState: state.state === 'PREPARED' && state.operationId === r.operationId ? 'PREPARED' : state.state === 'CONFIRMED' && state.commitment === r.nextCommitment ? 'CONFIRMED' : 'UNCERTAIN' }; },
  };
  return { db, options, authority, genesis, executor: createAsyncCommitExecutor({ ...options, authority, genesis }) };
}

for (const mode of ['success', 'full-schema', 'lost-confirmation', 'suppressed', 'audit-failure', 'invalid-email']) {
  test(`journalled consent grant ${mode}`, async () => {
    const oldSend = process.env.SEND_ENABLED, oldTest = process.env.TEST_SEND_ENABLED;
    process.env.SEND_ENABLED = 'false'; process.env.TEST_SEND_ENABLED = 'false';
    const f = fixture({ suppressed: mode === 'suppressed', failAudit: mode === 'audit-failure', full: mode === 'full-schema', lostConfirmation: mode === 'lost-confirmation', badEmail: mode === 'invalid-email' });
    try {
      const args = { tenant: 't', contact: 'c', purpose: 'marketing', actor: 'actor', evidence: 'fixture', now: new Date('2026-11-09T12:00:00Z') };
      await assert.rejects(f.executor.run({ db: f.db, phase: 'consent-grant' }, () => {}), /unavailable/);
      const run = () => runMainExecutorOperationWithGuard(f.executor, () => true, 'rehearseConsentGrant', args);
      if (mode === 'success' || mode === 'full-schema') {
        const result = await run();
        assert.equal(result.confirmed, true);
        assert.equal(result.httpAcknowledgementPermitted, false);
        assert.equal(f.db.prepare('SELECT count(*) n FROM intake_subscription_epochs WHERE epoch_id=? AND current=1').get(result.value.epochId).n, 1);
        assert.equal(f.db.prepare("SELECT count(*) n FROM intake_consent_audit WHERE epoch_id=? AND action='grant'").get(result.value.epochId).n, 1);
        assert.equal(f.db.prepare("SELECT count(*) n FROM posta_freshness_log WHERE operation_type='consent-grant'").get().n, 1);
      } else if (mode === 'lost-confirmation') {
        await assert.rejects(run(), /uncertain/);
        assert.equal(f.db.prepare('SELECT count(*) n FROM intake_subscription_epochs').get().n, 1);
        assert.equal(f.db.prepare('SELECT count(*) n FROM intake_consent_audit').get().n, 1);
        assert.equal(f.db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n, 1);
        f.executor.close();
        f.executor = createAsyncCommitExecutor({ ...f.options, authority: f.authority, genesis: f.genesis });
        const reconciled = await runMainExecutorOperationWithGuard(f.executor, () => true, 'reconcileCommitted');
        assert.equal(reconciled.reconciled, true);
        assert.equal(reconciled.httpAcknowledgementPermitted, false);
        assert.equal(f.db.prepare('SELECT count(*) n FROM intake_subscription_epochs').get().n, 1);
        assert.equal(f.db.prepare('SELECT count(*) n FROM intake_consent_audit').get().n, 1);
      } else {
        await assert.rejects(run(), /uncertain/);
        assert.equal(f.db.prepare('SELECT count(*) n FROM intake_subscription_epochs').get().n, 0);
        assert.equal(f.db.prepare('SELECT count(*) n FROM intake_consent_audit').get().n, 0);
        assert.equal(f.db.prepare('SELECT count(*) n FROM posta_freshness_log').get().n, 0);
        assert.equal(f.executor.status().uncertain, true);
      }
    } finally {
      f.executor.close(); f.db.close();
      if (oldSend === undefined) delete process.env.SEND_ENABLED; else process.env.SEND_ENABLED = oldSend;
      if (oldTest === undefined) delete process.env.TEST_SEND_ENABLED; else process.env.TEST_SEND_ENABLED = oldTest;
    }
  });
}
