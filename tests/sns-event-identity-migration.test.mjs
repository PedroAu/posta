import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createStore } from "../server/db.mjs";
import { activateMaintenance } from "../server/maintenance.mjs";
import { applyUp, captureProtectedState, inspectDatabase, loadMigrations } from "../server/migrations/runner.mjs";
import { SNS_IDENTITY_SCHEMA_SQL } from "../server/migrations/0003-sns-event-identity.mjs";

test("migration SNS preserva marcador legado, exige manutenção e protege nova identidade", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-sns-migration-"));
  const path = join(dir, "test.sqlite");
  const store = createStore(path);
  const db = store.db;
  const env = { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" };
  try {
    const all = (await loadMigrations()).filter((migration) => migration.id <= "0003");
    const base = all.filter((migration) => migration.id <= "0002");
    const opts = { db, databasePath: path, env, backupDirectory: join(dir, "backups") };
    assert.deepEqual(applyUp({ ...opts, migrations: base }).applied, ["0001", "0002"]);
    db.prepare("INSERT INTO provider_events VALUES(?,?,?,?)").run("legacy", "provider", "Complaint", "2026-01-01T00:00:00Z");
    assert.throws(() => applyUp({ ...opts, migrations: all }), /manutenção/i);
    assert.equal(activateMaintenance(db, "fixture-owner").drained, true);
    const before = db.prepare("SELECT * FROM provider_events").all().map((row) => ({ ...row }));
    const result = applyUp({ ...opts, migrations: all, backupDirectory: join(dir, "upgrade") });
    assert.deepEqual(result.applied, ["0003"]);
    assert.deepEqual(db.prepare("SELECT * FROM provider_events").all().map((row) => ({ ...row })), before);
    assert.equal(inspectDatabase(db, all, env).databaseValid, true);
    const backup = new DatabaseSync(join(dir, "upgrade", result.backup.file), { readOnly: true });
    try {
      assert.deepEqual(backup.prepare("SELECT * FROM provider_events").all().map((row) => ({ ...row })), before);
      assert.equal(backup.prepare("SELECT name FROM sqlite_master WHERE name='sns_event_identities'").get(), undefined);
    } finally { backup.close(); }
    db.prepare("INSERT INTO sns_event_identities VALUES(?,?,1,?,?)").run("topic", "message", Buffer.alloc(32, 1), Buffer.alloc(32, 2));
    const protectedState = captureProtectedState(db);
    const rowCount = protectedState.essential.feedback.count;
    assert.ok(rowCount >= 2);
    assert.throws(() => db.prepare("UPDATE sns_event_identities SET digest=?").run(Buffer.alloc(32, 3)), /imutável/);
    assert.throws(() => db.exec("DELETE FROM sns_event_identities"), /imutável/);
    assert.throws(() => db.prepare("INSERT OR REPLACE INTO sns_event_identities VALUES(?,?,1,?,?)").run("topic", "message", Buffer.alloc(32), Buffer.alloc(32)), /imutável/);
    db.exec("CREATE TRIGGER unexpected_sns_trigger AFTER INSERT ON sns_event_identities BEGIN SELECT 1; END");
    assert.equal(inspectDatabase(db, all, env).databaseValid, false);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("fixture que aplicou a versão experimental anterior da 0003 não é reinterpretada", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-sns-old-0003-"));
  const path = join(dir, "test.sqlite");
  const store = createStore(path);
  const db = store.db;
  const env = { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" };
  try {
    const all = await loadMigrations();
    const base = all.filter((migration) => migration.id <= "0002");
    const opts = { db, databasePath: path, env, backupDirectory: join(dir, "backups") };
    applyUp({ ...opts, migrations: base });
    activateMaintenance(db, "fixture-owner");
    db.exec(SNS_IDENTITY_SCHEMA_SQL.replace("IN (1,2)", "=1"));
    const migration = all.find((item) => item.id === "0003");
    db.prepare("INSERT INTO schema_migrations VALUES(?,?,?,?,?,?)").run("0003", migration.name, "719c63702ed53c18005d16322689ff4e1260e7968d95b1a9581f71c682a36544", "2026-11-05T00:00:00.000Z", 0, migration.description);
    db.prepare("INSERT INTO sns_event_identities VALUES(?,?,1,?,?)").run("topic", "old", Buffer.alloc(32, 1), Buffer.alloc(32, 2));
    assert.deepEqual(inspectDatabase(db, all, env).migrations.checksumMismatches, ["0003"]);
    assert.throws(() => applyUp({ ...opts, migrations: all }), /Checksum divergente/);
    assert.equal(db.prepare("SELECT digest_version FROM sns_event_identities WHERE message_id='old'").get().digest_version, 1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
