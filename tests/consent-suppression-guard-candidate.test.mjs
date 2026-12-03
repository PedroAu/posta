import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CURRENT_SCHEMA_SQL } from '../server/migrations/0001-current-schema.mjs';
import { APPROVAL_SCHEMA_SQL } from '../server/migrations/0002-campaign-approval.mjs';
import { SNS_IDENTITY_SCHEMA_SQL } from '../server/migrations/0003-sns-event-identity.mjs';
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from '../server/migrations/0004-maintenance-attribution.mjs';
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from '../server/migrations/0005-campaign-schedule-intents.mjs';
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from '../server/migrations/0006-schedule-operation-reconciliation.mjs';
import { QUEUE_RECONCILIATION_SCHEMA_SQL } from '../server/migrations/0007-queue-reconciliation.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL, grantExplicitConsent } from '../server/consent-ledger.mjs';
import { SUPPRESSION_LOOKUP_SQL } from '../server/migrations/0009-suppression-lookup.mjs';
import candidate from '../server/migrations/0010-consent-suppression-guard.mjs';
import { applyUp, captureProtectedState, loadMigrations } from '../server/migrations/runner.mjs';
import { activateMaintenance } from '../server/maintenance.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(CURRENT_SCHEMA_SQL+APPROVAL_SCHEMA_SQL+SNS_IDENTITY_SCHEMA_SQL+MAINTENANCE_ATTRIBUTION_SCHEMA_SQL+CAMPAIGN_SCHEDULE_SCHEMA_SQL+SCHEDULE_OPERATIONS_SCHEMA_SQL+QUEUE_RECONCILIATION_SCHEMA_SQL+CONSENT_LEDGER_SCHEMA_SQL+SUPPRESSION_LOOKUP_SQL);
  db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('t','Teste',0,'{}');
  db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('owner','t','owner@example.invalid','Owner','hash');
  db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('c','t','person@example.invalid','Pessoa','tag','subscribed',1,'fixture','2026-11-01T00:00:00.000Z');
  const now=new Date('2026-11-05T12:00:00Z');
  const epoch=grantExplicitConsent(db,{tenant:'t',contact:'c',actor:'owner',purpose:'marketing',evidence:'fixture',now});
  db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run('j','t','campaign','c','person@example.invalid','queued','ses','','','','','token',now.toISOString());
  return { db, now, epoch };
}

test('candidate guards direct job binding against case-variant suppression without changing records', () => {
  const {db,now,epoch}=fixture();
  try {
    candidate.preflight(db);
    db.prepare('INSERT INTO suppressions VALUES(?,?,?)').run('t','PERSON@example.invalid',now.toISOString());
    const bind=() => db.prepare('INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)').run('j','t','c',epoch,'marketing',now.toISOString());
    db.exec('SAVEPOINT probe'); bind(); db.exec('ROLLBACK TO probe; RELEASE probe');
    db.exec('BEGIN IMMEDIATE'); candidate.up(db); candidate.validateSchema(db); db.exec('COMMIT');
    assert.throws(bind,/Vínculo indisponível/);
    assert.equal(db.prepare('SELECT count(*) n FROM intake_job_consent').get().n,0);
    assert.equal(db.prepare('SELECT count(*) n FROM suppressions').get().n,1);
    assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,1);
    db.prepare('DELETE FROM suppressions').run(); bind();
    assert.equal(db.prepare('SELECT count(*) n FROM intake_job_consent').get().n,1);
  } finally { db.close(); }
});

test('candidate refuses a modified catalog and requires a transaction', () => {
  const {db}=fixture();
  try {
    assert.throws(()=>candidate.up(db),/Transação/);
    db.exec('BEGIN'); candidate.up(db); db.exec('COMMIT');
    candidate.validateSchema(db);
    db.exec('CREATE TABLE unexpected_candidate_table(x)');
    assert.throws(()=>candidate.validateSchema(db),/Schema incompatível/);
  } finally { db.close(); }
});

test('catalogue migration 0010 preserves data and verifies a local backup', async () => {
  const dir=mkdtempSync(join(tmpdir(),'posta-consent-0010-'));
  const path=join(dir,'fixture.sqlite'), db=new DatabaseSync(path);
  const env={SEND_ENABLED:'false',TEST_SEND_ENABLED:'false'};
  try {
    db.exec(readFileSync('tests/fixtures/legacy-v0.sql','utf8'));
    const migrations=(await loadMigrations()).filter(item=>item.id<='0010'), prior=migrations.filter(item=>item.id<='0009');
    applyUp({db,databasePath:path,migrations:prior,backupDirectory:join(dir,'prior'),env});
    db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('t','Fixture',0,'{}');
    db.prepare('INSERT INTO suppressions VALUES(?,?,?)').run('t','PERSON@example.invalid','2026-11-05T00:00:00.000Z');
    assert.equal(activateMaintenance(db,'fixture').drained,true);
    const before=captureProtectedState(db).sha256;
    const result=applyUp({db,databasePath:path,migrations,backupDirectory:join(dir,'upgrade'),env});
    assert.deepEqual(result.applied,['0010']);
    assert.equal(result.backup.integrity,'ok');
    assert.equal(result.backup.protectedState.sha256,before);
    assert.equal(captureProtectedState(db).sha256,before);
    assert.equal(applyUp({db,databasePath:path,migrations,backupDirectory:join(dir,'again'),env}).changed,false);
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
