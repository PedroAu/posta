import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, createStoreFromValidatedConnection } from "../server/db.mjs";
import { applyUp, captureProtectedState, loadMigrations } from "../server/migrations/runner.mjs";
import { inspectOfflineBootstrapSnapshot } from "../server/operational-preflight.mjs";
import { createMaintenanceV2 } from "../server/maintenance-v2.mjs";

const env = { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" };

test("store V2 aceita catálogo 0010 sem criar lease nem alterar dados", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-store-v2-"));
  const path = join(dir, "fixture.sqlite");
  const original = createStore(path);
  const { db } = original;
  try {
    const migrations = await loadMigrations();
    applyUp({ db, databasePath: path, migrations, env, backupDirectory: join(dir, "backup") });
    const before = captureProtectedState(db);
    db.exec("PRAGMA recursive_triggers=OFF; PRAGMA query_only=ON");
    const store = await createStoreFromValidatedConnection(db);
    assert.notEqual(store.db, db);
    assert.equal(store.startupRelease, null);
    assert.equal(db.prepare("PRAGMA recursive_triggers").get().recursive_triggers,1);
    assert.equal(db.prepare("PRAGMA query_only").get().query_only, 1);
    assert.equal(captureProtectedState(db).sha256, before.sha256);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'posta_maintenance_lease:%'").get().n, 0);
    assert.throws(() => db.prepare("INSERT INTO meta VALUES('fixture','value')").run());
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("store V2 recusa 0009 pendente sem alterar dados", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'posta-store-v2-pending-'));
  const path = join(dir, 'fixture.sqlite'), { db } = createStore(path);
  try {
    const migrations = await loadMigrations();
    applyUp({ db, databasePath: path, migrations: migrations.filter(migration => migration.id <= "0009"), env, backupDirectory: join(dir, 'backup') });
    const before = captureProtectedState(db).sha256;
    await assert.rejects(createStoreFromValidatedConnection(db), /Catálogo/);
    assert.equal(captureProtectedState(db).sha256, before);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM meta WHERE key LIKE 'posta_maintenance_lease:%'").get().n, 0);
  } finally { db.close(); rmSync(dir, { recursive:true, force:true }); }
});

test("store V2 recusa conexões com ATTACH ou objetos TEMP existentes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-store-v2-namespaces-"));
  const path = join(dir, "fixture.sqlite");
  const { db } = createStore(path);
  try {
    const migrations = await loadMigrations();
    applyUp({ db, databasePath: path, migrations, env, backupDirectory: join(dir, "backup") });
    db.exec("CREATE TEMP TABLE entities(id TEXT, tenant TEXT, kind TEXT, data TEXT, created TEXT)");
    await assert.rejects(createStoreFromValidatedConnection(db), /Namespace/);
    db.exec("DROP TABLE temp.entities; CREATE TEMP VIEW shadow AS SELECT 1 AS value");
    await assert.rejects(createStoreFromValidatedConnection(db), /Namespace/);
    db.exec("DROP VIEW temp.shadow; CREATE TEMP TRIGGER shadow_trigger AFTER INSERT ON main.tenants BEGIN SELECT 1; END");
    await assert.rejects(createStoreFromValidatedConnection(db), /Namespace/);
    db.exec("DROP TRIGGER temp.shadow_trigger; ATTACH DATABASE ':memory:' AS extra");
    await assert.rejects(createStoreFromValidatedConnection(db), /Namespace/);
    db.exec("DETACH DATABASE extra");
    const loading = createStoreFromValidatedConnection(db);
    db.exec("CREATE TEMP TABLE entities(id TEXT)");
    await assert.rejects(loading, /Namespace/);
    db.exec("DROP TABLE temp.entities");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("store V2 bloqueia DDL e detecta namespace criado após validação", async () => {
  for (const mutation of ["CREATE TEMP TABLE entities(id TEXT)", "ATTACH DATABASE ':memory:' AS extra"]) {
    const dir = mkdtempSync(join(tmpdir(), "posta-store-v2-late-"));
    const path = join(dir, "fixture.sqlite");
    const { db } = createStore(path);
    try {
      const migrations = await loadMigrations();
      applyUp({ db, databasePath: path, migrations, env, backupDirectory: join(dir, "backup") });
      const store = await createStoreFromValidatedConnection(db);
      const statement = store.db.prepare("SELECT COUNT(*) AS n FROM entities");
      assert.throws(() => store.db.exec("ATTACH DATABASE ':memory:' AS extra"), /Comando/);
      assert.throws(() => store.db.prepare("CREATE TEMP TABLE entities(id TEXT)"), /Comando/);
      assert.throws(() => store.db.exec("PRAGMA writable_schema=ON"), /Comando/);
      assert.equal(statement.get().n, 0);
      // Deliberate violation through retained privileged raw connection: the
      // wrapper must fail permanently, not silently use a shadowing table.
      db.exec(mutation);
      assert.throws(() => statement.get(), /Conexão validada/);
      assert.throws(() => store.list("tenant", "campaigns"), /Conexão validada/);
      if (mutation.startsWith("CREATE")) db.exec("DROP TABLE temp.entities");
      else db.exec("DETACH DATABASE extra");
      assert.throws(() => store.list("tenant", "campaigns"), /Conexão validada/);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test("store V2 recusa conexão sem suporte ao estado transacional", async () => {
  await assert.rejects(createStoreFromValidatedConnection({ exec() {}, prepare() {} }), /Conexão/);
});

test("conexão encapsulada é utilizável pela manutenção V2 sem lease legado", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-store-v2-maintenance-"));
  const path = join(dir, "fixture.sqlite");
  const { db } = createStore(path);
  try {
    const migrations = await loadMigrations();
    applyUp({ db, databasePath: path, migrations, env, backupDirectory: join(dir, "backup") });
    const store = await createStoreFromValidatedConnection(db);
    const maintenance = await createMaintenanceV2({ store, identity: { installationId: "fixture-installation", hostId: "fixture-host", bootId: "fixture-boot" }, appUrl: "https://posta.example.invalid" });
    const operation = maintenance.acquire("worker");
    assert.ok(operation);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM maintenance_operations WHERE kind='worker' AND state='open'").get().n, 1);
    maintenance.release(operation);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM maintenance_operations WHERE kind='worker' AND state='closed'").get().n, 1);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("store V2 recusa esquema antigo ou adulterado e preserva transações alheias", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-store-v2-invalid-"));
  const path = join(dir, "fixture.sqlite");
  const { db } = createStore(path);
  try {
    const before = captureProtectedState(db);
    await assert.rejects(createStoreFromValidatedConnection(db), /Catálogo/);
    assert.equal(captureProtectedState(db).sha256, before.sha256);
    assert.equal(db.prepare("PRAGMA query_only").get().query_only, 0);
    const loading = createStoreFromValidatedConnection(db);
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO meta VALUES('fixture-during-catalogue','present')").run();
    await assert.rejects(loading, /Conexão/);
    assert.equal(db.isTransaction, true);
    assert.equal(db.prepare("PRAGMA query_only").get().query_only, 0);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='fixture-during-catalogue'").get().value, "present");
    db.exec("ROLLBACK");
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO meta VALUES('fixture-owned-transaction','present')").run();
    await assert.rejects(createStoreFromValidatedConnection(db), /Conexão/);
    assert.equal(db.isTransaction, true);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='fixture-owned-transaction'").get().value, "present");
    db.exec("ROLLBACK");
    const migrations = await loadMigrations();
    applyUp({ db, databasePath: path, migrations, env, backupDirectory: join(dir, "backup") });
    db.exec("CREATE TRIGGER unexpected_bootstrap AFTER INSERT ON maintenance_operations BEGIN SELECT 1; END");
    const tampered = captureProtectedState(db);
    await assert.rejects(createStoreFromValidatedConnection(db), /Catálogo/);
    assert.equal(captureProtectedState(db).sha256, tampered.sha256);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("preflight de snapshot isolado verifica 0010 sem criar WAL ou autorizar operação", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "posta-offline-bootstrap-"));
  const path = join(dir, "fixture.sqlite");
  const { db } = createStore(path);
  try {
    const migrations = await loadMigrations();
    applyUp({ db, databasePath: path, migrations, env, backupDirectory: join(dir, "backup") });
  } finally { db.close(); }
  try {
    const before = readFileSync(path);
    assert.deepEqual(await inspectOfflineBootstrapSnapshot(path), { catalogVersion: "0018", catalogVerified: true, operationalReady: false });
    assert.deepEqual(readFileSync(path), before);
    assert.equal(existsSync(`${path}-wal`), false);
    assert.equal(existsSync(`${path}-shm`), false);
    writeFileSync(`${path}-wal`, "fixture");
    await assert.rejects(inspectOfflineBootstrapSnapshot(path), /indisponível/);
    assert.equal(readFileSync(`${path}-wal`, "utf8"), "fixture");
    rmSync(`${path}-wal`);
    writeFileSync(`${path}-shm`, "fixture");
    await assert.rejects(inspectOfflineBootstrapSnapshot(path), /indisponível/);
    rmSync(`${path}-shm`);
    symlinkSync(path, join(dir, "alias.sqlite"));
    await assert.rejects(inspectOfflineBootstrapSnapshot(join(dir, "alias.sqlite")), /indisponível/);
    await assert.rejects(inspectOfflineBootstrapSnapshot(join(dir, "missing.sqlite")), /indisponível/);
    assert.deepEqual(readFileSync(path), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("preflight imutável recusa snapshot de schema antigo", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "posta-offline-bootstrap-old-"));
  const path = join(dir, "fixture.sqlite");
  const { db } = createStore(path);
  db.close();
  try {
    const before = readFileSync(path);
    await assert.rejects(inspectOfflineBootstrapSnapshot(path), /indisponível/);
    assert.deepEqual(readFileSync(path), before);
    assert.equal(existsSync(`${path}-wal`), false);
    assert.equal(existsSync(`${path}-shm`), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
