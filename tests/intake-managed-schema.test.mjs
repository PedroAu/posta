import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRecoveryCoordinator } from "../server/intake/recovery-coordinator.mjs";

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "posta-schema-test-"));
  const spoolDb = new DatabaseSync(join(directory, "spool.sqlite"));
  const mainDb = new DatabaseSync(join(directory, "main.sqlite"));
  let valid = true;
  const barrier = { withAttempt(_context, operation) { return operation({ assertFence() { if (!valid) throw new Error("fence unavailable"); } }); } };
  const config = { spoolDb, mainDb, barrier, proof: "fixture", installationId: "i", tenantId: "t", generationId: "g", policyVersion: "p", policy: { allowCurrent: true, allowHistorical: false }, clock: { now: () => new Date("2026-11-05T12:00:00.000Z") }, resolveToken: () => { throw new Error("not configured"); }, verifySns: async () => {}, withIdentityLock: (_id, fn) => fn(), keyProvider: { activeWrite() { throw new Error("not configured"); }, readById() { throw new Error("not configured"); } }, attestationVerifier: { verifyWrite() { throw new Error("not configured"); } }, maxRecords: 2, maxPayloadBytes: 100 };
  return { spoolDb, mainDb, config, loseFence() { valid = false; }, restoreFence() { valid = true; }, close() { spoolDb.close(); mainDb.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("managed schema and version are initialized atomically and validated on reopening", () => {
  const f = setup();
  try {
    const first = createRecoveryCoordinator(f.config);
    assert.deepEqual({ ...f.spoolDb.prepare("SELECT singleton,version FROM intake_managed_schema").get() }, { singleton: 1, version: 1 });
    first.close();
    const second = createRecoveryCoordinator(f.config);
    assert.deepEqual(second.status(), { clean: false, httpAcknowledgementPermitted: false });
    second.close();
  } finally { f.close(); }
});

test("fence loss during each schema DDL rolls back every object and ledger", () => {
  for (let failAt = 1; failAt <= 8; failAt++) {
    const f = setup();
    try {
      const original = f.spoolDb.exec.bind(f.spoolDb);
      let creates = 0;
      f.spoolDb.exec = (sql) => {
        const result = original(sql);
        if (/^CREATE /.test(sql) && ++creates === failAt) f.loseFence();
        return result;
      };
      assert.throws(() => createRecoveryCoordinator(f.config), /fence unavailable/, `DDL ${failAt}`);
      assert.equal(f.spoolDb.isTransaction, false);
      assert.equal(f.spoolDb.prepare("SELECT COUNT(*) n FROM main.sqlite_schema WHERE name LIKE 'intake_%' AND sql IS NOT NULL").get().n, 0, `DDL ${failAt}`);
    } finally { f.close(); }
  }
});

test("fence loss after inserting schema version still rolls back the whole schema", () => {
  const f = setup();
  try {
    const original = f.spoolDb.prepare.bind(f.spoolDb);
    f.spoolDb.prepare = (sql) => {
      const statement = original(sql);
      if (!sql.startsWith("INSERT INTO intake_managed_schema")) return statement;
      return { run(...args) { const result = statement.run(...args); f.loseFence(); return result; } };
    };
    assert.throws(() => createRecoveryCoordinator(f.config), /fence unavailable/);
    assert.equal(f.spoolDb.prepare("SELECT COUNT(*) n FROM main.sqlite_schema WHERE name LIKE 'intake_%' AND sql IS NOT NULL").get().n, 0);
  } finally { f.close(); }
});

test("fence loss after schema commit reports failure and preserves committed schema", () => {
  const f = setup();
  try {
    const original = f.spoolDb.exec.bind(f.spoolDb);
    f.spoolDb.exec = (sql) => { const result = original(sql); if (sql === "COMMIT") f.loseFence(); return result; };
    assert.throws(() => createRecoveryCoordinator(f.config), /fence unavailable/);
    assert.equal(f.spoolDb.prepare("SELECT COUNT(*) n FROM intake_managed_schema").get().n, 1);
    f.spoolDb.exec = original;
    f.restoreFence();
    const reopened = createRecoveryCoordinator(f.config);
    assert.equal(reopened.status().clean, false);
    reopened.close();
  } finally { f.close(); }
});

test("unversioned legacy schema, changed schema and changed ledger fail closed without migration", () => {
  const legacy = setup();
  try {
    legacy.spoolDb.exec("CREATE TABLE intake_nonce_epochs(preserved TEXT); INSERT INTO intake_nonce_epochs VALUES('legacy')");
    assert.throws(() => createRecoveryCoordinator(legacy.config), /unversioned spool requires migration/);
    assert.equal(legacy.spoolDb.prepare("SELECT preserved FROM intake_nonce_epochs").get().preserved, "legacy");
    assert.equal(legacy.spoolDb.prepare("SELECT COUNT(*) n FROM main.sqlite_schema WHERE name='intake_managed_schema'").get().n, 0);
  } finally { legacy.close(); }
  for (const damage of ["DROP INDEX intake_intents_key_history_idx", "UPDATE intake_managed_schema SET checksum='altered'"]) {
    const f = setup();
    try {
      const first = createRecoveryCoordinator(f.config);
      first.close();
      f.spoolDb.exec(damage);
      assert.throws(() => createRecoveryCoordinator(f.config), /managed schema/);
    } finally { f.close(); }
  }
});

test("managed schema refuses attached databases, temporary shadows and unexpected triggers", () => {
  for (const sql of ["ATTACH DATABASE ':memory:' AS other", "CREATE TEMP TABLE intake_managed_schema(singleton INTEGER)"]) {
    const f = setup();
    try {
      f.spoolDb.exec(sql);
      assert.throws(() => createRecoveryCoordinator(f.config), /namespace unavailable|database identity unavailable/);
      assert.equal(f.spoolDb.prepare("SELECT COUNT(*) n FROM main.sqlite_schema WHERE name='intake_managed_schema'").get().n, 0);
    } finally { f.close(); }
  }
  const f = setup();
  try {
    const first = createRecoveryCoordinator(f.config);
    first.close();
    f.spoolDb.exec("CREATE TRIGGER fixture_trigger AFTER INSERT ON intake_spool_intents BEGIN SELECT 1; END");
    assert.throws(() => createRecoveryCoordinator(f.config), /unexpected object/);
  } finally { f.close(); }
});

test("same physical file, hardlinks and unknown memory identities are rejected before barrier or mutation", () => {
  for (const kind of ["same-file", "hardlink", "private-memory", "shared-memory"]) {
    const f = setup();
    let a;
    let b;
    const directory = mkdtempSync(join(tmpdir(), "posta-schema-alias-"));
    try {
      if (kind === "same-file" || kind === "hardlink") {
        const path = join(directory, "shared.sqlite");
        a = new DatabaseSync(path);
        const other = kind === "hardlink" ? join(directory, "alias.sqlite") : path;
        if (kind === "hardlink") linkSync(path, other);
        b = new DatabaseSync(other);
      } else {
        const path = kind === "private-memory" ? ":memory:" : `file:fixture-${Date.now()}-${Math.random()}?mode=memory&cache=shared`;
        a = new DatabaseSync(path);
        b = new DatabaseSync(path);
      }
      a.exec("CREATE TABLE preserved(value TEXT); INSERT INTO preserved VALUES('before')");
      const beforeSchema = a.prepare("SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
      const beforePragmas = [a.prepare("PRAGMA foreign_keys").get().foreign_keys, a.prepare("PRAGMA synchronous").get().synchronous];
      let barrierCalls = 0;
      const config = { ...f.config, spoolDb: a, mainDb: b, barrier: { withAttempt() { barrierCalls++; throw new Error("unexpected barrier"); } } };
      assert.throws(() => createRecoveryCoordinator(config), /database identity unavailable/, kind);
      assert.equal(barrierCalls, 0, kind);
      assert.deepEqual(a.prepare("SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all(), beforeSchema, kind);
      assert.deepEqual([a.prepare("PRAGMA foreign_keys").get().foreign_keys, a.prepare("PRAGMA synchronous").get().synchronous], beforePragmas, kind);
      assert.equal(a.prepare("SELECT value FROM preserved").get().value, "before", kind);
    } finally { b?.close(); a?.close(); f.close(); rmSync(directory, { recursive: true, force: true }); }
  }
});

test("unknown intake objects or indexes on managed tables are not adopted or silently accepted", () => {
  for (const kind of ["legacy-table", "extra-table", "extra-index", "extra-view"]) {
    const f = setup();
    try {
      if (kind === "legacy-table") f.spoolDb.exec("CREATE TABLE intake_future_legacy(value TEXT); INSERT INTO intake_future_legacy VALUES('preserved')");
      else {
        const first = createRecoveryCoordinator(f.config);
        first.close();
        if (kind === "extra-table") f.spoolDb.exec("CREATE TABLE intake_future_legacy(value TEXT); INSERT INTO intake_future_legacy VALUES('preserved')");
        if (kind === "extra-index") f.spoolDb.exec("CREATE UNIQUE INDEX extra_unexpected ON intake_spool_intents(tenant)");
        if (kind === "extra-view") f.spoolDb.exec("CREATE VIEW intake_unexpected AS SELECT * FROM intake_spool_intents");
      }
      const before = f.spoolDb.prepare("SELECT name,type,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
      assert.throws(() => createRecoveryCoordinator(f.config), /unexpected object/, kind);
      assert.deepEqual(f.spoolDb.prepare("SELECT name,type,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all(), before, kind);
      if (["legacy-table", "extra-table"].includes(kind)) assert.equal(f.spoolDb.prepare("SELECT value FROM intake_future_legacy").get().value, "preserved");
      if (kind === "legacy-table") assert.equal(f.spoolDb.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='intake_managed_schema'").get().n, 0);
    } finally { f.close(); }
  }
});

test("the separately managed recovery barrier is allowed only with its known schema", () => {
  const f = setup();
  try {
    f.spoolDb.exec("CREATE TABLE intake_recovery_barrier (installation TEXT PRIMARY KEY, store_id TEXT NOT NULL, store_generation TEXT NOT NULL, policy TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('UNCERTAIN','RECONCILING','CHECKPOINTED')), fence_generation TEXT NOT NULL, last_attempt TEXT NOT NULL, updated_at TEXT NOT NULL); INSERT INTO intake_recovery_barrier VALUES('i','store','g','p','UNCERTAIN','','','2026-11-05T12:00:00.000Z')");
    const coordinator = createRecoveryCoordinator(f.config);
    assert.equal(f.spoolDb.prepare("SELECT state FROM intake_recovery_barrier").get().state, "UNCERTAIN");
    coordinator.close();
  } finally { f.close(); }
  const changed = setup();
  try {
    changed.spoolDb.exec("CREATE TABLE intake_recovery_barrier (installation TEXT); INSERT INTO intake_recovery_barrier VALUES('preserved')");
    assert.throws(() => createRecoveryCoordinator(changed.config), /barrier schema mismatch/);
    assert.equal(changed.spoolDb.prepare("SELECT installation FROM intake_recovery_barrier").get().installation, "preserved");
    assert.equal(changed.spoolDb.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='intake_managed_schema'").get().n, 0);
  } finally { changed.close(); }
});
