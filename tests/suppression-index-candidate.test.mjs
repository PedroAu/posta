import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyUp, captureProtectedState, inspectDatabase, loadMigrations } from '../server/migrations/runner.mjs';
import { activateMaintenance } from '../server/maintenance.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { inspectJournalledMigrationPreflight } from '../server/intake/journalled-migration-preflight.mjs';

test('candidate suppression index migrates a fixture with verified backup and preserves data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-index-candidate-'));
  const path = join(dir, 'fixture.sqlite'), db = new DatabaseSync(path);
  const env = { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' };
  try {
    db.exec(readFileSync('tests/fixtures/legacy-v0.sql', 'utf8'));
    const all = (await loadMigrations()).filter(item => item.id <= '0009');
    const base = all.slice(0, -1), candidate = all.slice(-1);
    assert.equal(base.at(-1).id, '0008');
    assert.deepEqual(candidate.map(item => item.id), ['0009']);
    applyUp({ db, databasePath:path, migrations:base, backupDirectory:join(dir, 'first-backup'), env });
    db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('t','fixture',0,'{}');
    const insert = db.prepare('INSERT INTO suppressions VALUES(?,?,?)');
    insert.run('t','Person@example.invalid','2026-11-05T12:00:00.000Z');
    insert.run('t','person@example.invalid','2026-11-05T12:00:00.000Z');
    assert.equal(activateMaintenance(db, 'fixture').drained, true);
    const before = captureProtectedState(db).sha256;
    const result = applyUp({ db, databasePath:path, migrations:[...base,...candidate], backupDirectory:join(dir, 'candidate-backup'), env });
    assert.deepEqual(result.applied, ['0009']);
    assert.equal(result.backup.integrity, 'ok');
    assert.equal(result.backup.protectedState.sha256, before);
    assert.equal(captureProtectedState(db).sha256, before);
    assert.equal(db.prepare('SELECT count(*) n FROM suppressions WHERE tenant=?').get('t').n, 2);
    assert.equal(db.prepare('SELECT count(*) n FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE').get('t','PERSON@example.invalid').n, 2);
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE').all('t','person@example.invalid');
    assert.match(plan[0].detail, /suppression_tenant_email_nocase/);
    assert.equal(inspectDatabase(db,[...base,...candidate],env).schemaVersion, '0009');
    assert.equal(inspectDatabase(db,base,env).databaseValid, false);
    assert.equal(applyUp({ db, databasePath:path, migrations:[...base,...candidate], backupDirectory:join(dir, 'again'), env }).changed, false);
    db.exec('CREATE INDEX unexpected_index ON contacts(name)');
    assert.throws(() => candidate[0].validateSchema(db), /Schema incompatível/);
  } finally { db.close(); rmSync(dir, { recursive:true, force:true }); }
});

test('ordinary migration refuses a journalled principal without changing its checkpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-index-journal-block-'));
  const path = join(dir, 'fixture.sqlite'), db = new DatabaseSync(path);
  const env = { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' };
  try {
    db.exec(readFileSync('tests/fixtures/legacy-v0.sql', 'utf8'));
    const migrations = (await loadMigrations()).filter(item => item.id <= '0009');
    applyUp({ db, databasePath:path, migrations:migrations.slice(0,-1), backupDirectory:join(dir,'first-backup'), env });
    assert.equal(activateMaintenance(db, 'fixture').drained, true);
    db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
    db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run('0','0','a'.repeat(64),'b'.repeat(64));
    const before = db.prepare('SELECT * FROM posta_freshness_head').get();
    const backupDirectory = join(dir,'blocked-backup');
    assert.throws(() => applyUp({ db, databasePath:path, migrations, backupDirectory, env }), /journal.*transição autenticada/i);
    assert.deepEqual(db.prepare('SELECT * FROM posta_freshness_head').get(), before);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE id='0009'").get().n,0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='suppression_tenant_email_nocase'").get().n,0);
    assert.equal(existsSync(backupDirectory), false);
  } finally { db.close(); rmSync(dir, { recursive:true, force:true }); }
});

test('journalled migration preflight inspects 0008 without granting authority or changing state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-index-preflight-'));
  const path = join(dir, 'fixture.sqlite'), db = new DatabaseSync(path);
  const env = { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' };
  try {
    db.exec(readFileSync('tests/fixtures/legacy-v0.sql', 'utf8'));
    const migrations = (await loadMigrations()).filter(item => item.id <= '0009');
    applyUp({ db, databasePath:path, migrations:migrations.slice(0,-1), backupDirectory:join(dir,'backup'), env });
    assert.equal(activateMaintenance(db, 'fixture').drained, true);
    db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
    db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run('0','0','a'.repeat(64),'b'.repeat(64));
    const before = captureProtectedState(db).sha256;
    db.exec('BEGIN');
    const result = inspectJournalledMigrationPreflight({ db, migrations, env });
    assert.deepEqual(result, { schemaVersion:'0008', targetVersion:'0009', structuralChecksPassed:true, journalAuthenticated:false, backupVerified:false, fencingProved:false, migrationAuthorized:false });
    assert.throws(() => inspectJournalledMigrationPreflight({ db, migrations, env:{...env,SEND_ENABLED:'true'} }), /indisponível/);
    assert.equal(db.isTransaction,true);
    db.exec('ROLLBACK');
    assert.equal(captureProtectedState(db).sha256,before);
    const checksum = db.prepare("SELECT checksum FROM schema_migrations WHERE id='0008'").get().checksum;
    db.prepare("UPDATE schema_migrations SET checksum=? WHERE id='0008'").run('0'.repeat(64));
    db.exec('BEGIN');
    assert.throws(() => inspectJournalledMigrationPreflight({ db, migrations, env }), /indisponível/);
    db.exec('ROLLBACK');
    db.prepare("UPDATE schema_migrations SET checksum=? WHERE id='0008'").run(checksum);
    db.exec('CREATE INDEX unexpected_index ON contacts(name); BEGIN');
    assert.throws(() => inspectJournalledMigrationPreflight({ db, migrations, env }), /indisponível/);
    db.exec('ROLLBACK');
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); rmSync(dir, { recursive:true, force:true }); }
});
