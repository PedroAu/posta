// Shared synthetic MAIN and local authority for closed ingress crash tests.
import {
  createAsyncCommitExecutor,
  FRESHNESS_JOURNAL_SCHEMA,
} from '../../server/intake/async-commit-executor.mjs';
import { computeMainCommitment } from '../../server/intake/main-checkpoint.mjs';

const ref = {
  version: 2,
  installationId: 'i',
  tenantId: 't',
  jobId: 'j',
  contactId: 'c',
  email: 'person@example.invalid',
  subscriptionEpochId: 'epoch',
  purposeId: 'purpose',
  consentSnapshot: [{ epochId: 'epoch', purposeId: 'purpose', active: true }],
};
export function fixtureReference() {
  return Buffer.from(JSON.stringify(ref));
}
export function resolveFixtureUnsubscribe(token) {
  if (token !== 'fixture-secret-token') throw Error('unknown');
  return { deliveryId: 'delivery', reference: fixtureReference() };
}

export function seedIngressMain(db, f) {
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
  db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
  db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
  const identity = { ...f.identity, storeId: 'main' },
    common = {
      integrityKey: f.integrityKey,
      assertFence: () => {},
      maxRows: 1000,
      maxBytes: 100000,
      maxJournalEntries: 100,
    };
  db.exec('BEGIN');
  const snapshot = computeMainCommitment({ db, ...identity, ...common });
  db.exec('ROLLBACK');
  const mainGenesis = { position: '0', version: '0', commitment: 'b'.repeat(64), snapshot: snapshot.commitment };
  db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(
    mainGenesis.position,
    mainGenesis.version,
    mainGenesis.commitment,
    mainGenesis.snapshot,
  );
  f.external.exec(
    "CREATE TABLE main_authority(state TEXT,version TEXT,position TEXT,commitment TEXT,operation_id TEXT); INSERT INTO main_authority VALUES('CONFIRMED','0','0','" +
      'b'.repeat(64) +
      "',NULL)",
  );
  return mainGenesis;
}

export function createIngressMainExecutor(db, f, mainGenesis) {
  const authority = {
    async reserve(r) {
      const s = f.external.prepare('SELECT * FROM main_authority').get();
      if (
        s.state !== 'CONFIRMED' ||
        s.version !== r.expectedVersion ||
        s.position !== r.previousPosition ||
        s.commitment !== r.previousCommitment
      )
        return { transport: 'UNKNOWN' };
      f.external.prepare("UPDATE main_authority SET state='PREPARED',operation_id=?").run(r.operationId);
      return { transport: 'RESPONSE_RECEIVED' };
    },
    async confirm(r) {
      const s = f.external.prepare('SELECT * FROM main_authority').get();
      if (s.state !== 'PREPARED' || s.operation_id !== r.operationId) return { transport: 'UNKNOWN' };
      f.external
        .prepare("UPDATE main_authority SET state='CONFIRMED',version=?,position=?,commitment=?,operation_id=NULL")
        .run((BigInt(r.expectedVersion) + 2n).toString(), r.position, r.nextCommitment);
      return { transport: 'RESPONSE_RECEIVED' };
    },
    async observe(r) {
      const s = f.external.prepare('SELECT * FROM main_authority').get();
      return {
        transport: 'RESPONSE_RECEIVED',
        remoteState:
          s.state === 'PREPARED' && s.operation_id === r.operationId
            ? 'PREPARED'
            : s.state === 'CONFIRMED' && s.commitment === r.nextCommitment
              ? 'CONFIRMED'
              : 'UNCERTAIN',
      };
    },
  };
  return createAsyncCommitExecutor({
    db,
    ...f.identity,
    storeId: 'main',
    integrityKey: f.integrityKey,
    assertFence: () => {},
    maxRows: 1000,
    maxBytes: 100000,
    maxJournalEntries: 100,
    authority,
    genesis: mainGenesis,
    resourceKind: 'main',
    requireScopedGuard: true,
  });
}
