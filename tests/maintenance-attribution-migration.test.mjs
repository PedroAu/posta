import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createStore } from "../server/db.mjs";
import { activateMaintenance } from "../server/maintenance.mjs";
import { applyDown, applyUp, captureProtectedState, createPreMutationBackup, inspectDatabase, loadMigrations } from "../server/migrations/runner.mjs";

const env = { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" };
const time = "2026-11-05T10:00:00.000Z";
const later = "2026-11-05T10:00:01.000Z";
const op = "00000000-0000-4000-8000-000000000001";
const op2 = "00000000-0000-4000-8000-000000000002";
const attempt = "10000000-0000-4000-8000-000000000001";
const attempt2 = "10000000-0000-4000-8000-000000000002";

function addJob(db, id = "job", tenant = "tenant", mode = "ses") {
  db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id, tenant, `campaign-${id}`, `contact-${id}`, `${id}@example.invalid`, "queued", mode, "html", "subject", "sender", "reply", `token-${id}`, null, null, time);
}
function addOperation(db, id = op, kind = "worker") {
  db.prepare("INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,?,?)").run(id, `posta_maintenance_lease:${id}`, kind, "installation", "instance", "host", "boot", time, null, "open");
}
function addAttempt(db, id = attempt, operation = op, tenant = "tenant", job = "job", channel = "worker") {
  db.prepare("INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)").run(id, operation, tenant, job, channel, time, null, "prepared", null);
}

test("0004 aditiva preserva histórico e backup, valida catálogo e bloqueia downgrade", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-maintenance-0004-"));
  const path = join(dir, "test.sqlite");
  const db = createStore(path).db;
  try {
    const migrations = (await loadMigrations()).filter((m) => m.id <= "0004");
    const prior = migrations.filter((m) => m.id <= "0003");
    const opts = { db, databasePath: path, env, backupDirectory: join(dir, "backup") };
    assert.deepEqual(applyUp({ ...opts, migrations: prior }).applied, ["0001", "0002", "0003"]);
    db.prepare("INSERT INTO meta VALUES(?,?)").run("posta_maintenance_lease:legacy", "http");
    const before = db.prepare("SELECT * FROM meta ORDER BY key").all().map((row) => ({ ...row }));
    assert.throws(() => applyUp({ ...opts, migrations }), /manutenção/i);
    assert.deepEqual(db.prepare("SELECT * FROM meta ORDER BY key").all().map((row) => ({ ...row })), before);
    // Fixture only: the legacy lease is removed to exercise a drained migration.
    db.prepare("DELETE FROM meta WHERE key=?").run("posta_maintenance_lease:legacy");
    activateMaintenance(db, "fixture-owner");
    const previousLedger = db.prepare("SELECT * FROM schema_migrations ORDER BY id").all().map((row) => ({ ...row }));
    const stateBefore = captureProtectedState(db);
    const result = applyUp({ ...opts, migrations, backupDirectory: join(dir, "upgrade") });
    assert.deepEqual(result.applied, ["0004"]);
    assert.deepEqual(db.prepare("SELECT * FROM schema_migrations WHERE id<='0003' ORDER BY id").all().map((row) => ({ ...row })), previousLedger);
    assert.equal(captureProtectedState(db).sha256, stateBefore.sha256);
    assert.equal(inspectDatabase(db, migrations, env).databaseValid, true);
    const backup = new DatabaseSync(join(dir, "upgrade", result.backup.file), { readOnly: true });
    try {
      assert.equal(backup.prepare("SELECT name FROM sqlite_master WHERE name='maintenance_operations'").get(), undefined);
      assert.ok(before.some((row) => row.key === "posta_maintenance_lease:legacy"));
    } finally { backup.close(); }
    assert.throws(() => applyDown({ ...opts, migrations }), /irreversível/);
    db.exec("CREATE TRIGGER unexpected_0004 AFTER INSERT ON maintenance_operations BEGIN SELECT 1; END");
    assert.equal(inspectDatabase(db, migrations, env).databaseValid, false);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("checksum anterior de 0004 experimental é recusado sem reinterpretação", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-maintenance-0004-checksum-"));
  const path = join(dir, "test.sqlite");
  const db = createStore(path).db;
  try {
    const migrations = await loadMigrations();
    const opts = { db, databasePath: path, env, migrations, backupDirectory: join(dir, "backup") };
    applyUp(opts);
    db.prepare("UPDATE schema_migrations SET checksum=? WHERE id='0004'").run("a6b014347578aff80dcd44c662d72d134546942d1c9a83e0d62c617a8c46494d");
    assert.deepEqual(inspectDatabase(db, migrations, env).migrations.checksumMismatches, ["0004"]);
    assert.throws(() => applyUp(opts), /Checksum divergente/);
    assert.equal(db.prepare("SELECT checksum FROM schema_migrations WHERE id='0004'").get().checksum, "a6b014347578aff80dcd44c662d72d134546942d1c9a83e0d62c617a8c46494d");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const foreignKeys of ["ON", "OFF"]) {
  test(`0004 bloqueia deriva, uncertain e colisões com FKs ${foreignKeys}`, async () => {
    const db = createStore(":memory:").db;
    try {
      const migrations = await loadMigrations();
      db.exec("BEGIN IMMEDIATE");
      for (const migration of migrations.filter(m => m.id >= '0002' && m.id <= '0009')) migration.up(db);
      db.exec("COMMIT");
      db.exec(`PRAGMA foreign_keys=${foreignKeys}; PRAGMA recursive_triggers=OFF`);
      db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("tenant", "Tenant", 0, "{}");
      db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("foreign", "Other", 0, "{}");
      addJob(db);
      addOperation(db);
      addAttempt(db);
      assert.throws(() => addAttempt(db, attempt2));
      assert.throws(() => addAttempt(db, attempt2, op, "foreign"));
      assert.throws(() => addAttempt(db, attempt2, op, "tenant", "missing"));
      assert.throws(() => db.prepare("UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=?").run(later, op));
      db.prepare("UPDATE maintenance_send_attempts SET state='uncertain',finished_at=? WHERE attempt_id=?").run(later, attempt);
      db.prepare("UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=?").run(later, op);
      for (const state of ["accepted", "not_started"]) assert.throws(() => db.prepare("UPDATE maintenance_send_attempts SET state=?,provider_id=? WHERE attempt_id=?").run(state, state === "accepted" ? "provider" : null, attempt));
      assert.throws(() => db.prepare("DELETE FROM maintenance_send_attempts WHERE attempt_id=?").run(attempt));
      assert.throws(() => db.prepare("INSERT OR REPLACE INTO maintenance_send_attempts SELECT * FROM maintenance_send_attempts WHERE attempt_id=?").run(attempt));
      assert.throws(() => db.prepare("DELETE FROM maintenance_operations WHERE operation_id=?").run(op));
      assert.throws(() => db.prepare("INSERT OR REPLACE INTO maintenance_operations SELECT * FROM maintenance_operations WHERE operation_id=?").run(op));
      assert.throws(() => db.prepare("UPDATE jobs SET tenant='foreign' WHERE id='job'").run());
      assert.throws(() => db.prepare("DELETE FROM jobs WHERE id='job'").run());
      assert.throws(() => db.exec("INSERT OR REPLACE INTO jobs SELECT * FROM jobs WHERE id='job'"));
      assert.throws(() => db.exec("INSERT OR REPLACE INTO tenants SELECT * FROM tenants WHERE id='tenant'"));
      addJob(db, "other", "foreign");
      assert.throws(() => db.exec("UPDATE OR REPLACE jobs SET token='token-job' WHERE id='other'"));
      assert.throws(() => db.exec("UPDATE OR REPLACE tenants SET id='tenant' WHERE id='foreign'"));
      db.prepare("UPDATE jobs SET status='failed' WHERE id='job'").run();
      addOperation(db, op2);
      assert.throws(() => addAttempt(db, attempt2, op2));
      assert.equal(db.prepare("SELECT state FROM maintenance_send_attempts WHERE attempt_id=?").get(attempt).state, "uncertain");
    } finally { db.close(); }
  });
}

test("0004 permite transições legítimas e recusa identidade e timestamps inválidos", async () => {
  const db = createStore(":memory:").db;
  try {
    const migrations = await loadMigrations();
    for (const migration of migrations.filter(m => m.id >= '0002' && m.id <= '0009')) migration.up(db);
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("tenant", "Tenant", 0, "{}");
    addJob(db);
    assert.throws(() => addOperation(db, "not-a-uuid"));
    addOperation(db);
    assert.throws(() => db.prepare("INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)").run(attempt, op, "tenant", "job", "worker", "2026-11-05 10:00:00", null, "prepared", null));
    assert.throws(() => addAttempt(db, attempt, op, "tenant", "job", "ses-test"));
    addAttempt(db);
    assert.throws(() => db.prepare("UPDATE maintenance_send_attempts SET state='accepted',finished_at=? WHERE attempt_id=?").run(later, attempt));
    db.prepare("UPDATE maintenance_send_attempts SET state='accepted',finished_at=?,provider_id=? WHERE attempt_id=?").run(later, "provider", attempt);
    db.prepare("UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=?").run(later, op);
    assert.throws(() => db.prepare("UPDATE maintenance_operations SET state='open',ended_at=NULL WHERE operation_id=?").run(op));
    assert.throws(() => db.prepare("UPDATE maintenance_send_attempts SET provider_id='other' WHERE attempt_id=?").run(attempt));
  } finally { db.close(); }
});

for (const foreignKeys of ["ON", "OFF"]) {
  test(`0004 valida todos os timestamps canônicos UTC e calendários com FKs ${foreignKeys}`, async () => {
    const db = createStore(":memory:").db;
    try {
      for (const migration of (await loadMigrations()).filter(m => m.id >= '0002' && m.id <= '0009')) migration.up(db);
      db.exec(`PRAGMA foreign_keys=${foreignKeys}`);
      db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("tenant", "Tenant", 0, "{}");
      addJob(db);
      const insertOperation = db.prepare("INSERT INTO maintenance_operations VALUES(?,?,?,?,?,?,?,?,?,?)");
      const insertAttempt = db.prepare("INSERT INTO maintenance_send_attempts VALUES(?,?,?,?,?,?,?,?,?)");
      const invalid = ["2026-11-05T24:59:59.999Z", "2026-11-05T24:00:00.000Z", "2026-02-29T10:00:00.000Z", "2026-04-31T10:00:00.000Z", "2026-11-05T23:60:00.000Z", "2026-11-05T23:59:60.000Z", "2026-13-01T10:00:00.000Z", "2026-11-05T10:00:00Z", "2026-11-05T10:00:00.000+00:00"];
      for (const timestamp of invalid) {
        assert.throws(() => insertOperation.run(op, `posta_maintenance_lease:${op}`, "worker", "installation", "instance", "host", "boot", timestamp, null, "open"), `operation started ${timestamp}`);
        assert.throws(() => insertOperation.run(op, `posta_maintenance_lease:${op}`, "worker", "installation", "instance", "host", "boot", time, timestamp, "closed"), `operation ended ${timestamp}`);
      }
      addOperation(db);
      for (const timestamp of invalid) {
        assert.throws(() => insertAttempt.run(attempt, op, "tenant", "job", "worker", timestamp, null, "prepared", null), `attempt started ${timestamp}`);
      }
      addAttempt(db);
      for (const timestamp of invalid) {
        assert.throws(() => db.prepare("UPDATE maintenance_send_attempts SET state='uncertain',finished_at=? WHERE attempt_id=?").run(timestamp, attempt), `attempt finished ${timestamp}`);
      }
      db.prepare("UPDATE maintenance_send_attempts SET state='uncertain',finished_at=? WHERE attempt_id=?").run(later, attempt);
      for (const timestamp of invalid) {
        assert.throws(() => db.prepare("UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=?").run(timestamp, op), `operation ended update ${timestamp}`);
      }
      db.prepare("UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=?").run(later, op);
      insertOperation.run(op2, `posta_maintenance_lease:${op2}`, "worker", "installation", "instance", "host", "boot", "2024-02-29T23:59:59.999Z", null, "open");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM maintenance_operations").get().n, 2);
    } finally { db.close(); }
  });
}

test("backup posterior à 0004 restaura operações e tentativas não vazias sem perda", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-maintenance-0004-restore-"));
  const path = join(dir, "test.sqlite");
  const db = createStore(path).db;
  try {
    const migrations = await loadMigrations();
    applyUp({ db, databasePath: path, env, migrations, backupDirectory: join(dir, "migration") });
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("tenant", "Tenant", 0, "{}");
    addJob(db);
    addOperation(db);
    addAttempt(db);
    db.prepare("UPDATE maintenance_send_attempts SET state='uncertain',finished_at=? WHERE attempt_id=?").run(later, attempt);
    db.prepare("UPDATE maintenance_operations SET state='closed',ended_at=? WHERE operation_id=?").run(later, op);
    const before = captureProtectedState(db);
    const backup = createPreMutationBackup({ databasePath: path, backupDirectory: join(dir, "backup"), action: "post-0004", schemaVersion: "0004" });
    assert.equal(backup.integrity, "ok");
    assert.equal(backup.protectedState.security.maintenanceOperations.count, 1);
    assert.equal(backup.protectedState.security.maintenanceAttempts.count, 1);
    assert.equal(backup.protectedState.sha256, before.sha256);
    const restoredPath = join(dir, "restored.sqlite");
    copyFileSync(join(dir, "backup", backup.file), restoredPath);
    const restored = new DatabaseSync(restoredPath, { readOnly: true });
    try {
      assert.equal(restored.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.equal(captureProtectedState(restored).sha256, before.sha256);
      assert.equal(restored.prepare("SELECT state FROM maintenance_send_attempts WHERE attempt_id=?").get(attempt).state, "uncertain");
      assert.equal(inspectDatabase(restored, migrations, env).databaseValid, true);
    } finally { restored.close(); }
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
