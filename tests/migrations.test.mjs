import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { activateMaintenance } from "../server/maintenance.mjs";
import {
  applyDown,
  applyUp,
  captureProtectedState,
  inspectDatabase,
  loadMigrations,
  readAppliedMigrations,
} from "../server/migrations/runner.mjs";

const productionMigrations = resolve("server/migrations");
const fixtureSql = readFileSync("tests/fixtures/legacy-v0.sql", "utf8");
const safeEnv = { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" };

test("ledger incompatível é recusado antes de leitura de histórico, backup ou mutação", async () => {
  const canonical = `CREATE TABLE schema_migrations(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  reversible INTEGER NOT NULL CHECK(reversible IN (0,1)),
  description TEXT NOT NULL
);`;
  const variants = [
    { label: "sem PK e linhas duplicadas", sql: canonical.replace("id TEXT PRIMARY KEY", "id TEXT"), duplicate: true },
    { label: "sem NOT NULL", sql: canonical.replace("name TEXT NOT NULL", "name TEXT") },
    { label: "sem CHECK", sql: canonical.replace(" CHECK(reversible IN (0,1))", "") },
    { label: "índice extra", sql: canonical, extra: "CREATE UNIQUE INDEX extra_ledger ON schema_migrations(name)" },
    { label: "trigger extra", sql: canonical, extra: "CREATE TRIGGER extra_ledger AFTER INSERT ON schema_migrations BEGIN DELETE FROM schema_migrations; END" },
    { label: "view no lugar do ledger", sql: "CREATE VIEW schema_migrations AS SELECT '0001' AS id" },
  ];
  const migrations = await loadMigrations(productionMigrations);
  for (const variant of variants) {
    const work = workspace();
    const db = createLegacy(work.databasePath);
    try {
      db.exec(variant.sql);
      if (variant.extra) db.exec(variant.extra);
      if (variant.duplicate) db.exec("INSERT INTO schema_migrations VALUES ('0001','x','x','x',1,'x'),('0001','x','x','x',1,'x')");
      const before = fileHash(work.databasePath);
      const status = inspectDatabase(db, migrations, safeEnv);
      assert.equal(status.ledgerCompatibility, "incompatible", variant.label);
      assert.equal(status.databaseValid, false, variant.label);
      assert.equal(status.readyForMigration, false, variant.label);
      for (const command of ["status", "preflight"]) {
        const output = JSON.parse(execFileSync(process.execPath,
          ["scripts/db-migrate.mjs", command, "--db", work.databasePath],
          { encoding: "utf8", env: { ...process.env, ...safeEnv } }));
        assert.equal(output.ledgerCompatibility, "incompatible", variant.label);
        assert.equal(output.readyForMigration, false, variant.label);
      }
      for (const action of [applyUp, applyDown]) {
        assert.throws(() => action({ db, databasePath: work.databasePath, migrations,
          backupDirectory: work.backupDirectory, env: safeEnv }), /schema_migrations incompatível/, variant.label);
      }
      assert.equal(existsSync(work.backupDirectory), false, variant.label);
      assert.equal(fileHash(work.databasePath), before, variant.label);
    } finally {
      db.close();
      rmSync(work.folder, { recursive: true });
    }
  }
});

test("metadados divergentes no ledger canônico impedem mutações", async () => {
  const work = workspace();
  const db = createLegacy(work.databasePath);
  try {
    const migrations = await loadMigrations(productionMigrations);
    applyUp({ db, databasePath: work.databasePath, migrations,
      backupDirectory: work.backupDirectory, env: safeEnv });
    for (const [column, value] of [["name", "alterado"], ["description", "alterado"], ["reversible", 1], ["applied_at", "inválido"]]) {
      db.exec("SAVEPOINT tamper");
      db.prepare(`UPDATE schema_migrations SET ${column}=? WHERE id='0001'`).run(value);
      const status = inspectDatabase(db, migrations, safeEnv);
      assert.equal(status.ledgerCompatibility, "ok", column);
      assert.equal(status.databaseValid, false, column);
      assert.deepEqual(status.migrations.metadataMismatches, ["0001"], column);
      db.exec("ROLLBACK TO tamper; RELEASE tamper");
    }
    db.prepare("UPDATE schema_migrations SET name=? WHERE id='0001'").run("alterado");
    for (const action of [applyUp, applyDown]) {
      assert.throws(() => action({ db, databasePath: work.databasePath, migrations,
        backupDirectory: work.backupDirectory, env: safeEnv }), /Metadados divergentes/);
    }
  } finally {
    db.close();
    rmSync(work.folder, { recursive: true });
  }
});

test("schema aplicado 0001 incompatível bloqueia status, preflight, up e down", async () => {
  for (const extra of [
    "CREATE TRIGGER dangerous AFTER INSERT ON contacts BEGIN DELETE FROM contacts WHERE id=NEW.id; END",
    "CREATE UNIQUE INDEX unsafe_contact_name ON contacts(tenant,name)",
  ]) {
    const work = workspace();
    const db = createLegacy(work.databasePath);
    try {
      const migrations = await loadMigrations(productionMigrations);
      const options = { db, databasePath: work.databasePath, migrations, backupDirectory: work.backupDirectory, env: safeEnv };
      applyUp(options);
      db.exec(extra);
      const status = inspectDatabase(db, migrations, safeEnv);
      assert.equal(status.schemaVersion, "0018");
      assert.equal(status.databaseValid, false);
      assert.equal(status.readyForMigration, false);
      assert.match(status.schemaCompatibility, /Schema incompatível/);
      for (const command of ["status", "preflight"]) {
        const output = JSON.parse(execFileSync(process.execPath,
          ["scripts/db-migrate.mjs", command, "--db", work.databasePath],
          { encoding: "utf8", env: { ...process.env, ...safeEnv } }));
        assert.equal(output.readyForMigration, false);
      }
      for (const action of [applyUp, applyDown]) {
        assert.throws(() => action(options), /Schema incompatível/);
      }
      assert.equal(db.prepare("SELECT COUNT(*) AS total FROM schema_migrations").get().total, 18);
      assert.equal(db.prepare("SELECT COUNT(*) AS total FROM contacts").get().total, 1);
    } finally {
      db.close();
      rmSync(work.folder, { recursive: true });
    }
  }
});

test("catálogo recusa migration sem contrato de schema versionado", async () => {
  const work = workspace();
  try {
    mkdirSync(work.migrationsDirectory);
    writeFileSync(join(work.migrationsDirectory, "0001-missing.mjs"),
      'export default {id:"0001",name:"missing",description:"test",reversible:false,up(){}};', "utf8");
    await assert.rejects(loadMigrations(work.migrationsDirectory), /Contrato de migration inválido/);
  } finally {
    rmSync(work.folder, { recursive: true });
  }
});

test("cada versão aplicada usa seu próprio contrato, inclusive após rollback", async () => {
  const work = workspace();
  const db = new DatabaseSync(work.databasePath);
  try {
    writeMigration(work.migrationsDirectory, "0001-first.mjs", `export default {
      id:"0001",name:"first",description:"test",reversible:true,
      validateSchema(db){if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='first_marker'").get())throw new Error("missing first")},
      up(db){db.exec("CREATE TABLE first_marker(id TEXT)")},down(db){db.exec("DROP TABLE first_marker")}};`);
    writeMigration(work.migrationsDirectory, "0002-second.mjs", `export default {
      id:"0002",name:"second",description:"test",reversible:true,
      preflight(db){if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='first_marker'").get())throw new Error("missing prerequisite")},
      validateSchema(db){if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='second_marker'").get())throw new Error("missing second")},
      up(db){db.exec("CREATE TABLE second_marker(id TEXT)")},down(db){db.exec("DROP TABLE second_marker")}};`);
    const migrations = await loadMigrations(work.migrationsDirectory);
    const options = { db, databasePath: work.databasePath, migrations, backupDirectory: work.backupDirectory, env: safeEnv };
    assert.deepEqual(applyUp(options).applied, ["0001", "0002"]);
    assert.equal(inspectDatabase(db, migrations, safeEnv).readyForMigration, true);
    assert.deepEqual(applyDown(options).reverted, ["0002"]);
    assert.equal(inspectDatabase(db, migrations, safeEnv).schemaVersion, "0001");
    db.exec("DROP TABLE first_marker");
    assert.equal(inspectDatabase(db, migrations, safeEnv).readyForMigration, false);
  } finally {
    db.close();
    rmSync(work.folder, { recursive: true });
  }
});

test("baseline recusa schema legado sem constraint de unicidade e desfaz ledger", async () => {
  const work = workspace();
  const db = new DatabaseSync(work.databasePath);
  try {
    db.exec(fixtureSql.replace(",UNIQUE(tenant,email)", ""));
    const migrations = await loadMigrations(productionMigrations);
    const status = inspectDatabase(db, migrations, safeEnv);
    assert.equal(status.readyForMigration, false);
    assert.match(status.schemaCompatibility, /contacts/);
    assert.throws(() => applyUp({
      db, databasePath: work.databasePath, migrations,
      backupDirectory: work.backupDirectory, env: safeEnv,
    }), /Schema legado incompatível com baseline: contacts/);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='schema_migrations'").get(), undefined);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM contacts").get().total, 1);
  } finally {
    db.close();
    rmSync(work.folder, { recursive: true });
  }
});

test("preflight e baseline recusam trigger destrutiva e CHECK desconhecido", async () => {
  for (const variant of ["trigger", "check"]) {
    const work = workspace();
    const db = new DatabaseSync(work.databasePath);
    try {
      db.exec(variant === "check"
        ? fixtureSql.replace("UNIQUE(tenant,email)", "UNIQUE(tenant,email),CHECK(length(email)>0)")
        : fixtureSql);
      if (variant === "trigger") {
        db.exec("CREATE TRIGGER dangerous AFTER INSERT ON contacts BEGIN DELETE FROM contacts WHERE id=NEW.id; END;");
      }
      const migrations = await loadMigrations(productionMigrations);
      const status = inspectDatabase(db, migrations, safeEnv);
      assert.equal(status.databaseValid, false);
      assert.equal(status.readyForMigration, false);
      assert.match(status.schemaCompatibility, variant === "trigger" ? /triggers/ : /CHECK/);
      assert.throws(() => applyUp({
        db, databasePath: work.databasePath, migrations,
        backupDirectory: work.backupDirectory, env: safeEnv,
      }), /Schema legado incompatível/);
      assert.equal(existsSync(work.backupDirectory), false);
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='schema_migrations'").get(), undefined);
      assert.equal(db.prepare("SELECT COUNT(*) AS total FROM contacts").get().total, 1);
    } finally {
      db.close();
      rmSync(work.folder, { recursive: true });
    }
  }
});

test("baseline recusa objetos e restrições não previstos antes de criar backup", async () => {
  const variants = [
    { label: "índice único extra", extra: "CREATE UNIQUE INDEX unsafe_contact_name ON contacts(tenant,name)" },
    { label: "índice sqliteX", extra: "CREATE UNIQUE INDEX sqliteXunsafe ON contacts(tenant,name)" },
    { label: "índice sqlite1", extra: "CREATE UNIQUE INDEX sqlite1unsafe ON contacts(tenant,name)" },
    { label: "tabela sqliteX", extra: "CREATE TABLE sqliteXunsafe(id TEXT)" },
    { label: "view sqliteX", extra: "CREATE VIEW sqliteXunsafe AS SELECT id FROM contacts" },
    { label: "índice não único extra", extra: "CREATE INDEX unknown_index ON contacts(name)" },
    { label: "índice parcial", extra: "CREATE INDEX partial_index ON contacts(name) WHERE consent=1" },
    { label: "colação alterada", sql: fixtureSql.replace("email TEXT NOT NULL,name TEXT", "email TEXT NOT NULL COLLATE NOCASE,name TEXT") },
    { label: "conflito alterado", sql: fixtureSql.replace("UNIQUE(tenant,email)", "UNIQUE(tenant,email) ON CONFLICT IGNORE") },
    { label: "view extra", extra: "CREATE VIEW unknown_view AS SELECT id FROM contacts" },
    { label: "tabela extra", extra: "CREATE TABLE unknown_table(id TEXT)" },
    { label: "chave estrangeira alterada", sql: fixtureSql.replace("REFERENCES tenants(id)", "REFERENCES tenants(id) ON DELETE CASCADE") },
    { label: "índice previsto alterado", sql: fixtureSql.replace("CREATE INDEX job_scope ON jobs(tenant,status)", "CREATE INDEX job_scope ON jobs(tenant,status DESC)") },
  ];
  for (const variant of variants) {
    const work = workspace();
    const db = new DatabaseSync(work.databasePath);
    try {
      db.exec(variant.sql || fixtureSql);
      if (variant.extra) db.exec(variant.extra);
      const migrations = await loadMigrations(productionMigrations);
      const status = inspectDatabase(db, migrations, safeEnv);
      assert.equal(status.databaseValid, false, variant.label);
      assert.equal(status.readyForMigration, false, variant.label);
      assert.throws(() => applyUp({
        db, databasePath: work.databasePath, migrations,
        backupDirectory: work.backupDirectory, env: safeEnv,
      }), /Schema legado incompatível/, variant.label);
      assert.equal(existsSync(work.backupDirectory), false, variant.label);
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='schema_migrations'").get(), undefined, variant.label);
      assert.equal(db.prepare("SELECT COUNT(*) AS total FROM contacts").get().total, 1, variant.label);
    } finally {
      db.close();
      rmSync(work.folder, { recursive: true });
    }
  }
});

test("up e down recusam backup de outro banco e aceitam alias do mesmo arquivo", async () => {
  const work = workspace();
  const otherPath = join(work.folder, "other.sqlite");
  const aliasPath = join(work.folder, "alias.sqlite");
  const db = new DatabaseSync(work.databasePath);
  const other = new DatabaseSync(otherPath);
  const memory = new DatabaseSync(":memory:");
  try {
    const migrations = await loadMigrations(productionMigrations);
    const options = { db, migrations, backupDirectory: work.backupDirectory, env: safeEnv };
    assert.throws(() => applyUp({ ...options, databasePath: otherPath }), /não corresponde/);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='schema_migrations'").get(), undefined);
    assert.equal(existsSync(work.backupDirectory), false);
    assert.throws(() => applyUp({ ...options, db: memory, databasePath: otherPath }), /arquivo identificável/);
    symlinkSync(work.databasePath, aliasPath);
    assert.deepEqual(applyUp({ ...options, databasePath: aliasPath }).applied, ["0001", "0002", "0003", "0004", "0005", "0006", "0007", "0008", "0009", "0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018"]);
    assert.throws(() => applyDown({ ...options, databasePath: otherPath }), /não corresponde/);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM schema_migrations").get().total, 18);
  } finally {
    db.close();
    other.close();
    memory.close();
    rmSync(work.folder, { recursive: true });
  }
});

test("up e down recusam hardlink divergente e backup por symlink captura WAL integral", async () => {
  for (const direction of ["up", "down"]) {
    const work = workspace();
    const hardlink = join(work.folder, "hardlink.sqlite");
    const symlink = join(work.folder, "symlink.sqlite");
    const db = createLegacy(work.databasePath);
    try {
      writeMigration(work.migrationsDirectory, "0001-reversible.mjs",
        `export default {id:"0001",name:"reversible",description:"test",reversible:true,up(db){db.exec("CREATE TABLE marker(id TEXT)")},down(db){db.exec("DROP TABLE marker")}};`);
      const migrations = await loadMigrations(work.migrationsDirectory);
      const options = { db, migrations, backupDirectory: work.backupDirectory, env: safeEnv };
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
      if (direction === "down") applyUp({ ...options, databasePath: work.databasePath });
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      linkSync(work.databasePath, hardlink);
      symlinkSync(work.databasePath, symlink);
      db.prepare("INSERT INTO entities VALUES(?,?,?,?,?)").run(
        `segment-${direction}`, "tenant-fixture", "segments", '{"tag":"wal-only"}', "2026-11-03T00:00:00Z",
      );
      assert.ok(statSync(`${work.databasePath}-wal`).size > 0);
      const action = direction === "up" ? applyUp : applyDown;
      const ledgerBefore = db.prepare("SELECT 1 FROM sqlite_master WHERE name='schema_migrations'").get();
      assert.throws(() => action({ ...options, databasePath: hardlink }), /não corresponde/);
      assert.deepEqual(db.prepare("SELECT 1 FROM sqlite_master WHERE name='schema_migrations'").get(), ledgerBefore);
      assert.equal(db.prepare("SELECT COUNT(*) AS total FROM entities WHERE kind='segments'").get().total, 1);
      const result = action({ ...options, databasePath: symlink });
      const backupDb = new DatabaseSync(join(work.backupDirectory, result.backup.file), { readOnly: true });
      try {
        assert.equal(backupDb.prepare("SELECT data FROM entities WHERE id=?").get(`segment-${direction}`).data, '{"tag":"wal-only"}');
      } finally {
        backupDb.close();
      }
    } finally {
      db.close();
      rmSync(work.folder, { recursive: true });
    }
  }
});

function fileHash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function workspace() {
  const folder = mkdtempSync(join(tmpdir(), "posta-migrations-test-"));
  return {
    folder,
    databasePath: join(folder, "fixture.sqlite"),
    backupDirectory: join(folder, "backups"),
    migrationsDirectory: join(folder, "migrations"),
  };
}

function createLegacy(path) {
  const db = new DatabaseSync(path);
  db.exec(fixtureSql);
  return db;
}

function writeMigration(directory, file, source) {
  mkdirSync(directory, { recursive: true });
  // These isolated synthetic migrations use a no-op contract unless a test
  // explicitly supplies its own validator; production migrations must provide one.
  writeFileSync(join(directory, file), source.includes("validateSchema") ? source : source.replace("export default {", "export default { validateSchema() {},"), "utf8");
}

test('falha de inspeção após commit informa alteração confirmada em up e down', async () => {
  const work = workspace();
  const db = createLegacy(work.databasePath);
  try {
    writeMigration(work.migrationsDirectory, '0001-marker.mjs', `export default {id:'0001',name:'marker',description:'test',reversible:true,up(db){db.exec('CREATE TABLE migration_marker(id TEXT PRIMARY KEY)')},down(db){db.exec('DROP TABLE migration_marker')}};`);
    const migrations = await loadMigrations(work.migrationsDirectory);
    const env = new Proxy(safeEnv, { get(target, property) {
      if (!db.isTransaction && property === 'SEND_ENABLED') throw new Error('synthetic post-commit observation failure');
      return target[property];
    } });
    const options = { db, databasePath: work.databasePath, migrations, backupDirectory: work.backupDirectory, env };
    assert.throws(() => applyUp(options), error => error.code === 'MIGRATION_COMMITTED_STATUS_UNAVAILABLE' && /Migration confirmada/.test(error.message));
    assert.equal(db.isTransaction, false);
    assert.equal(db.prepare("SELECT count(*) n FROM schema_migrations WHERE id='0001'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='migration_marker'").get().n, 1);
    assert.throws(() => applyDown(options), error => error.code === 'MIGRATION_COMMITTED_STATUS_UNAVAILABLE' && /Rollback confirmado/.test(error.message));
    assert.equal(db.isTransaction, false);
    assert.equal(db.prepare("SELECT count(*) n FROM schema_migrations WHERE id='0001'").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='migration_marker'").get().n, 0);
  } finally { db.close(); rmSync(work.folder, { recursive: true, force: true }); }
});

test('resposta perdida ao confirmar commit exige reconciliação sem presumir rollback', async () => {
  const work = workspace();
  const db = createLegacy(work.databasePath);
  try {
    writeMigration(work.migrationsDirectory, '0001-marker.mjs', `export default {id:'0001',name:'marker',description:'test',reversible:true,up(db){db.exec('CREATE TABLE migration_marker(id TEXT PRIMARY KEY)')},down(db){db.exec('DROP TABLE migration_marker')}};`);
    const migrations = await loadMigrations(work.migrationsDirectory);
    const connection = new Proxy(db, { get(target, property) {
      if (property === 'exec') return sql => { const result = target.exec(sql); if (sql === 'COMMIT') throw new Error('synthetic lost response'); return result; };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const options = { db: connection, databasePath: work.databasePath, migrations, backupDirectory: work.backupDirectory, env: safeEnv };
    assert.throws(() => applyUp(options), error => error.code === 'MIGRATION_COMMIT_OUTCOME_UNKNOWN');
    assert.equal(db.prepare("SELECT count(*) n FROM schema_migrations WHERE id='0001'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='migration_marker'").get().n, 1);
    assert.throws(() => applyDown(options), error => error.code === 'MIGRATION_COMMIT_OUTCOME_UNKNOWN');
    assert.equal(db.prepare("SELECT count(*) n FROM schema_migrations WHERE id='0001'").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='migration_marker'").get().n, 0);
  } finally { db.close(); rmSync(work.folder, { recursive: true, force: true }); }
});

function concurrencyMigration({ marker, attempt, done, direction }) {
  const probe = `
    writeFileSync(${JSON.stringify(marker)}, "locked");
    const deadline = Date.now() + 3000;
    while (!existsSync(${JSON.stringify(attempt)})) {
      if (Date.now() > deadline) throw new Error("concurrent writer did not attempt");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    if (existsSync(${JSON.stringify(done)})) throw new Error("writer escaped migration lock");
  `;
  return `
    import { existsSync, writeFileSync } from "node:fs";
    export default {
      id: "0001", name: "concurrency-${direction}", description: "test",
      reversible: true,
      up(db) {
        db.exec("CREATE TABLE concurrency_marker(id TEXT PRIMARY KEY)");
        ${direction === "up" ? probe : ""}
      },
      down(db) {
        ${direction === "down" ? probe : ""}
        db.exec("DROP TABLE concurrency_marker");
      }
    };
  `;
}

function startConcurrentContactWriter({ databasePath, marker, attempt, done, id }) {
  const code = `
    const { existsSync, writeFileSync } = require("node:fs");
    const { DatabaseSync } = require("node:sqlite");
    const [databasePath, marker, attempt, done, id] = process.argv.slice(1);
    const deadline = Date.now() + 5000;
    while (!existsSync(marker)) {
      if (Date.now() > deadline) process.exit(12);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    writeFileSync(attempt, "attempted");
    const db = new DatabaseSync(databasePath);
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
    db.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)").run(
      id, "tenant-fixture", id + "@example.invalid", "Concorrente", "Curso",
      "subscribed", 1, "concurrency-test", "2026-10-25T16:00:00.000Z"
    );
    db.close();
    writeFileSync(done, "committed");
  `;
  return spawn(
    process.execPath,
    ["-e", code, "--", databasePath, marker, attempt, done, id],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
}

test("up migra banco novo e legado de forma determinística, idempotente e com manifesto verificável", async () => {
  const empty = workspace();
  const legacy = workspace();
  let emptyDb;
  let legacyDb;
  try {
    const migrations = await loadMigrations(productionMigrations);
    emptyDb = new DatabaseSync(empty.databasePath);
    const emptyResult = applyUp({
      db: emptyDb,
      databasePath: empty.databasePath,
      migrations,
      backupDirectory: empty.backupDirectory,
      env: safeEnv,
      now: new Date("2026-10-25T15:00:00.000Z"),
    });
    assert.deepEqual(emptyResult.applied, ["0001", "0002", "0003", "0004", "0005", "0006", "0007", "0008", "0009", "0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018"]);
    assert.equal(emptyResult.status.schemaVersion, "0018");
    assert.equal(emptyResult.status.integrity, "ok");

    legacyDb = createLegacy(legacy.databasePath);
    const before = captureProtectedState(legacyDb);
    const result = applyUp({
      db: legacyDb,
      databasePath: legacy.databasePath,
      migrations,
      backupDirectory: legacy.backupDirectory,
      env: safeEnv,
      now: new Date("2026-10-25T15:01:00.000Z"),
    });
    assert.deepEqual(result.applied, ["0001", "0002", "0003", "0004", "0005", "0006", "0007", "0008", "0009", "0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018"]);
    assert.deepEqual(captureProtectedState(legacyDb), before);
    assert.equal(result.status.integrity, "ok");
    assert.equal(result.status.foreignKeyViolations, 0);
    assert.equal(result.status.activeQueue, 0);

    const manifestPath = join(
      legacy.backupDirectory,
      result.backup.manifestFile,
    );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.integrity, "ok");
    assert.equal(manifest.schemaVersion, null);
    assert.deepEqual(manifest.counts, {
      tenants: 1,
      users: 1,
      contacts: 1,
      suppressions: 1,
      campaigns: 1,
      jobs: 1,
      feedback: 2,
      settings: 1,
    });
    assert.equal(manifest.protectedState.security.sessions.count, 1);
    assert.equal(manifest.protectedState.security.internalCredentials.count, 1);
    assert.equal(
      manifest.sha256,
      fileHash(manifest.destination),
    );
    assert.equal(statSync(manifest.destination).mode & 0o777, 0o600);
    assert.equal(statSync(manifestPath).mode & 0o777, 0o600);

    const second = applyUp({
      db: legacyDb,
      databasePath: legacy.databasePath,
      migrations,
      backupDirectory: legacy.backupDirectory,
      env: safeEnv,
    });
    assert.equal(second.changed, false);
    assert.equal(second.backup, null);
    assert.deepEqual(captureProtectedState(legacyDb), before);
  } finally {
    emptyDb?.close();
    legacyDb?.close();
    rmSync(empty.folder, { recursive: true });
    rmSync(legacy.folder, { recursive: true });
  }
});

test("status e preflight são somente leitura, exigem --db e não expõem segredos", async () => {
  const work = workspace();
  let db;
  try {
    db = createLegacy(work.databasePath);
    const migrations = await loadMigrations(productionMigrations);
    applyUp({
      db,
      databasePath: work.databasePath,
      migrations,
      backupDirectory: work.backupDirectory,
      env: safeEnv,
    });
    db.close();
    db = undefined;
    const beforeHash = fileHash(work.databasePath);
    const env = {
      ...process.env,
      SEND_ENABLED: "false",
      TEST_SEND_ENABLED: "false",
      AWS_SECRET_ACCESS_KEY: "do-not-print-this",
    };
    for (const command of ["status", "preflight"]) {
      const output = execFileSync(
        process.execPath,
        ["scripts/db-migrate.mjs", command, "--db", work.databasePath],
        { encoding: "utf8", env },
      );
      const parsed = JSON.parse(output);
      assert.equal(parsed.databaseValid, true);
      assert.equal(parsed.readyForMigration, false);
      assert.equal(parsed.maintenanceRequired, true);
      assert.equal(parsed.gates.send, "disabled");
      assert.equal(parsed.gates.testSend, "disabled");
      assert.equal(parsed.counts.contacts, 1);
      assert.equal(output.includes("do-not-print-this"), false);
      assert.equal(output.includes(work.databasePath), false);
    }
    const afterHash = fileHash(work.databasePath);
    assert.equal(afterHash, beforeHash);
    const missing = spawnSync(process.execPath, ["scripts/db-migrate.mjs", "status"], {
      encoding: "utf8",
    });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /--db é obrigatório/);
  } finally {
    db?.close();
    rmSync(work.folder, { recursive: true });
  }
});

test("entry point executa up e recusa down irreversível com caminho e backup explícitos", () => {
  const work = workspace();
  try {
    const common = [
      "--db",
      work.databasePath,
      "--backup-dir",
      work.backupDirectory,
    ];
    const upOutput = execFileSync(
      process.execPath,
      ["scripts/db-migrate.mjs", "up", ...common],
      {
        encoding: "utf8",
        env: { ...process.env, ...safeEnv },
      },
    );
    const up = JSON.parse(upOutput);
    assert.equal(up.changed, true);
    assert.deepEqual(up.applied, ["0001", "0002", "0003", "0004", "0005", "0006", "0007", "0008", "0009", "0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018"]);
    assert.equal(up.database.filename, "fixture.sqlite");
    assert.equal(upOutput.includes(work.databasePath), false);
    assert.equal(upOutput.includes(work.backupDirectory), false);
    assert.equal(up.backup.file.includes("/"), false);
    assert.equal(up.backup.manifestFile.includes("/"), false);
    const maintenanceDb = new DatabaseSync(work.databasePath);
    activateMaintenance(maintenanceDb, "fixture");
    maintenanceDb.close();
    const down = spawnSync(
      process.execPath,
      ["scripts/db-migrate.mjs", "down", ...common, "--steps", "2"],
      { encoding: "utf8", env: { ...process.env, ...safeEnv } },
    );
    assert.notEqual(down.status, 0);
    assert.match(down.stderr, /0018 é irreversível; aplique uma correção forward/);
    assert.equal(down.stderr.includes(work.databasePath), false);
    assert.equal(down.stderr.includes(work.backupDirectory), false);
    const db = new DatabaseSync(work.databasePath, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS total FROM schema_migrations").get().total, 18);
      assert.ok(
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tenants'")
          .get(),
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(work.folder, { recursive: true });
  }
});

test("checksum divergente e falha parcial bloqueiam sem persistir mudanças", async () => {
  const checksumWork = workspace();
  const failureWork = workspace();
  let checksumDb;
  let failureDb;
  try {
    writeMigration(
      checksumWork.migrationsDirectory,
      "0001-reversible.mjs",
      `export default {id:"0001",name:"reversible",description:"test",reversible:true,up(db){db.exec("CREATE TABLE reversible_marker(id TEXT PRIMARY KEY)")},down(db){db.exec("DROP TABLE reversible_marker")}};`,
    );
    checksumDb = new DatabaseSync(checksumWork.databasePath);
    let migrations = await loadMigrations(checksumWork.migrationsDirectory);
    applyUp({
      db: checksumDb,
      databasePath: checksumWork.databasePath,
      migrations,
      backupDirectory: checksumWork.backupDirectory,
      env: safeEnv,
    });
    writeFileSync(
      join(checksumWork.migrationsDirectory, "0001-reversible.mjs"),
      `export default {validateSchema(){},id:"0001",name:"changed",description:"changed",reversible:true,up(db){db.exec("CREATE TABLE changed(id TEXT)")},down(db){db.exec("DROP TABLE changed")}};`,
    );
    migrations = await loadMigrations(checksumWork.migrationsDirectory);
    assert.throws(
      () =>
        applyUp({
          db: checksumDb,
          databasePath: checksumWork.databasePath,
          migrations,
          backupDirectory: checksumWork.backupDirectory,
          env: safeEnv,
        }),
      /Checksum divergente/,
    );
    assert.equal(
      checksumDb.prepare("SELECT COUNT(*) AS total FROM schema_migrations").get().total,
      1,
    );

    writeMigration(
      failureWork.migrationsDirectory,
      "0001-fails.mjs",
      `export default {id:"0001",name:"fails",description:"test",reversible:false,up(db){db.exec("CREATE TABLE must_rollback(id TEXT)");throw new Error("controlled failure")}};`,
    );
    failureDb = new DatabaseSync(failureWork.databasePath);
    const failingMigrations = await loadMigrations(failureWork.migrationsDirectory);
    assert.throws(
      () =>
        applyUp({
          db: failureDb,
          databasePath: failureWork.databasePath,
          migrations: failingMigrations,
          backupDirectory: failureWork.backupDirectory,
          env: safeEnv,
        }),
      /controlled failure/,
    );
    assert.equal(
      failureDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='must_rollback'")
        .get(),
      undefined,
    );
    assert.equal(
      failureDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
        .get(),
      undefined,
    );
  } finally {
    checksumDb?.close();
    failureDb?.close();
    rmSync(checksumWork.folder, { recursive: true });
    rmSync(failureWork.folder, { recursive: true });
  }
});

test("falha ao preparar backup ou manifesto interrompe up antes da mutação", async () => {
  const work = workspace();
  let db;
  try {
    const invalidBackupDirectory = join(work.folder, "not-a-directory");
    writeFileSync(invalidBackupDirectory, "occupied", "utf8");
    db = new DatabaseSync(work.databasePath);
    const migrations = await loadMigrations(productionMigrations);
    assert.throws(
      () =>
        applyUp({
          db,
          databasePath: work.databasePath,
          migrations,
          backupDirectory: invalidBackupDirectory,
          env: safeEnv,
        }),
      /Falha ao preparar ou verificar backup pré-migration/,
    );
    assert.equal(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
        .get(),
      undefined,
    );
    assert.equal(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tenants'")
        .get(),
      undefined,
    );
  } finally {
    db?.close();
    rmSync(work.folder, { recursive: true });
  }
});

test("diretório existente não tem permissões alteradas e backup inseguro é recusado", async () => {
  const work = workspace();
  let db;
  try {
    mkdirSync(work.backupDirectory, { mode: 0o755 });
    chmodSync(work.backupDirectory, 0o755);
    const before = statSync(work.backupDirectory).mode & 0o777;
    db = new DatabaseSync(work.databasePath);
    const migrations = await loadMigrations(productionMigrations);
    assert.throws(() => applyUp({
      db, databasePath: work.databasePath, migrations,
      backupDirectory: work.backupDirectory, env: safeEnv,
    }), /Falha ao preparar ou verificar backup/);
    assert.equal(statSync(work.backupDirectory).mode & 0o777, before);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='schema_migrations'").get(), undefined);
  } finally {
    db?.close();
    rmSync(work.folder, { recursive: true });
  }
});

test("down reversível preserva os oito grupos e recusa migration irreversível antes de qualquer alteração", async () => {
  const reversible = workspace();
  const irreversible = workspace();
  let reversibleDb;
  let irreversibleDb;
  try {
    writeMigration(
      reversible.migrationsDirectory,
      "0001-reversible.mjs",
      `export default {id:"0001",name:"reversible",description:"test",reversible:true,up(db){db.exec("CREATE TABLE reversible_marker(id TEXT PRIMARY KEY); INSERT INTO reversible_marker VALUES('ok')")},down(db){db.exec("DROP TABLE reversible_marker")}};`,
    );
    reversibleDb = createLegacy(reversible.databasePath);
    const before = captureProtectedState(reversibleDb);
    const reversibleMigrations = await loadMigrations(reversible.migrationsDirectory);
    applyUp({
      db: reversibleDb,
      databasePath: reversible.databasePath,
      migrations: reversibleMigrations,
      backupDirectory: reversible.backupDirectory,
      env: safeEnv,
    });
    const result = applyDown({
      db: reversibleDb,
      databasePath: reversible.databasePath,
      migrations: reversibleMigrations,
      backupDirectory: reversible.backupDirectory,
      env: safeEnv,
    });
    assert.deepEqual(result.reverted, ["0001"]);
    assert.deepEqual(captureProtectedState(reversibleDb), before);
    assert.equal(result.status.integrity, "ok");

    writeMigration(
      irreversible.migrationsDirectory,
      "0001-irreversible.mjs",
      `export default {id:"0001",name:"irreversible",description:"test",reversible:false,up(db){db.exec("CREATE TABLE irreversible_marker(id TEXT PRIMARY KEY)")}};`,
    );
    irreversibleDb = new DatabaseSync(irreversible.databasePath);
    const irreversibleMigrations = await loadMigrations(irreversible.migrationsDirectory);
    applyUp({
      db: irreversibleDb,
      databasePath: irreversible.databasePath,
      migrations: irreversibleMigrations,
      backupDirectory: irreversible.backupDirectory,
      env: safeEnv,
    });
    const databaseHash = fileHash(irreversible.databasePath);
    const backupFilesBefore = existsSync(irreversible.backupDirectory)
      ? statSync(irreversible.backupDirectory).mtimeMs
      : 0;
    assert.throws(
      () =>
        applyDown({
          db: irreversibleDb,
          databasePath: irreversible.databasePath,
          migrations: irreversibleMigrations,
          backupDirectory: irreversible.backupDirectory,
          env: safeEnv,
        }),
      /0001 é irreversível; aplique uma correção forward/,
    );
    assert.equal(
      fileHash(irreversible.databasePath),
      databaseHash,
    );
    assert.equal(statSync(irreversible.backupDirectory).mtimeMs, backupFilesBefore);
    assert.equal(
      irreversibleDb.prepare("SELECT COUNT(*) AS total FROM schema_migrations").get().total,
      1,
    );
  } finally {
    reversibleDb?.close();
    irreversibleDb?.close();
    rmSync(reversible.folder, { recursive: true });
    rmSync(irreversible.folder, { recursive: true });
  }
});

test("snapshot schema-aware detecta todos os campos críticos e protege sessões/credenciais por hash", () => {
  const work = workspace();
  const db = createLegacy(work.databasePath);
  const protectedTables = [
    ["tenants", "essential", "tenants"],
    ["tenants", "essential", "settings", new Set(["id", "settings"])],
    ["users", "essential", "users"],
    ["contacts", "essential", "contacts"],
    ["suppressions", "essential", "suppressions"],
    ["entities", "essential", "campaigns"],
    ["jobs", "essential", "jobs"],
    ["job_feedback", "essential", "feedback"],
    ["provider_events", "essential", "feedback"],
    ["sessions", "security", "sessions"],
    ["meta", "security", "internalCredentials"],
  ];
  try {
    db.exec("PRAGMA foreign_keys=OFF");
    const testedFields = new Set();
    for (const [table, section, group, selectedColumns] of protectedTables) {
      const columns = db.prepare(`PRAGMA table_info("${table}")`).all();
      for (const column of columns) {
        if (selectedColumns && !selectedColumns.has(column.name)) continue;
        const before = captureProtectedState(db);
        const quotedColumn = `"${column.name}"`;
        const expression = column.type.toUpperCase().includes("INT")
          ? `COALESCE(${quotedColumn},0)+1`
          : `COALESCE(${quotedColumn},'')||'-changed'`;
        db.exec("BEGIN IMMEDIATE");
        try {
          db.exec(`UPDATE "${table}" SET ${quotedColumn}=${expression}`);
          const after = captureProtectedState(db);
          assert.notEqual(
            after[section][group].sha256,
            before[section][group].sha256,
            `${table}.${column.name} deve alterar o digest protegido de ${group}`,
          );
          testedFields.add(`${table}.${column.name}`);
        } finally {
          db.exec("ROLLBACK");
        }
      }
    }
    for (const field of [
      "users.password",
      "jobs.html",
      "jobs.subject",
      "jobs.sender",
      "jobs.reply_to",
      "provider_events.type",
      "sessions.expires",
      "meta.value",
    ]) {
      assert.equal(testedFields.has(field), true, `${field} deve ser exercitado`);
    }
    const snapshot = captureProtectedState(db);
    assert.equal(snapshot.security.sessions.keys, undefined);
    assert.equal(snapshot.security.internalCredentials.keys, undefined);
    assert.equal(JSON.stringify(snapshot).includes("session-fixture"), false);
    assert.equal(JSON.stringify(snapshot).includes("fixture-not-a-secret"), false);
  } finally {
    db.close();
    rmSync(work.folder, { recursive: true });
  }
});

test("preflight separa validade do banco e bloqueia fila ativa, gates enabled ou unset", async () => {
  const work = workspace();
  let db = createLegacy(work.databasePath);
  try {
    const migrations = await loadMigrations(productionMigrations);
    let status = inspectDatabase(db, migrations, safeEnv);
    assert.equal(status.databaseValid, true);
    assert.equal(status.readyForMigration, true);

    db.prepare("UPDATE jobs SET status='queued' WHERE id='job-fixture'").run();
    status = inspectDatabase(db, migrations, safeEnv);
    assert.equal(status.databaseValid, true);
    assert.equal(status.activeQueue, 1);
    assert.equal(status.readyForMigration, false);
    assert.throws(
      () =>
        applyUp({
          db,
          databasePath: work.databasePath,
          migrations,
          backupDirectory: work.backupDirectory,
          env: safeEnv,
        }),
      /fila ativa/,
    );
    assert.equal(existsSync(work.backupDirectory), false);
    assert.equal(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
        .get(),
      undefined,
    );

    db.prepare("UPDATE jobs SET status='suppressed' WHERE id='job-fixture'").run();
    status = inspectDatabase(db, migrations, {
      SEND_ENABLED: "true",
      TEST_SEND_ENABLED: "false",
    });
    assert.equal(status.databaseValid, true);
    assert.equal(status.readyForMigration, false);
    assert.throws(
      () =>
        applyUp({
          db,
          databasePath: work.databasePath,
          migrations,
          backupDirectory: work.backupDirectory,
          env: { SEND_ENABLED: "true", TEST_SEND_ENABLED: "false" },
        }),
      /gates devem estar explicitamente disabled/,
    );
    status = inspectDatabase(db, migrations, {});
    assert.equal(status.gates.send, "unset");
    assert.equal(status.gates.testSend, "unset");
    assert.equal(status.readyForMigration, false);
    status = inspectDatabase(db, migrations, {
      SEND_ENABLED: "FALSE",
      TEST_SEND_ENABLED: "false",
    });
    assert.equal(status.gates.send, "invalid");
    assert.equal(status.readyForMigration, false);

    applyUp({
      db,
      databasePath: work.databasePath,
      migrations,
      backupDirectory: work.backupDirectory,
      env: safeEnv,
    });
    db.close();
    db = undefined;

    const envFromDotenv = { ...process.env };
    delete envFromDotenv.SEND_ENABLED;
    delete envFromDotenv.TEST_SEND_ENABLED;
    const dotenvPath = join(work.folder, "migration-test.env");
    writeFileSync(dotenvPath, "SEND_ENABLED=false\n", "utf8");
    envFromDotenv.DOTENV_CONFIG_PATH = dotenvPath;
    const dotenvResult = JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/db-migrate.mjs", "preflight", "--db", work.databasePath],
        { encoding: "utf8", env: envFromDotenv },
      ),
    );
    assert.equal(dotenvResult.gates.send, "disabled");
    assert.equal(dotenvResult.gates.testSend, "unset");
    assert.equal(dotenvResult.readyForMigration, false);

    const explicitOverride = JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/db-migrate.mjs", "preflight", "--db", work.databasePath],
        {
          encoding: "utf8",
          env: {
            ...envFromDotenv,
            SEND_ENABLED: "true",
            TEST_SEND_ENABLED: "false",
          },
        },
      ),
    );
    assert.equal(explicitOverride.gates.send, "enabled");
    assert.equal(explicitOverride.gates.testSend, "disabled");
    assert.equal(explicitOverride.readyForMigration, false);
  } finally {
    db?.close();
    rmSync(work.folder, { recursive: true });
  }
});

test("lock de escrita cobre snapshot e migration em up e down", async () => {
  for (const direction of ["up", "down"]) {
    const work = workspace();
    const marker = join(work.folder, `${direction}.lock`);
    const attempt = join(work.folder, `${direction}.attempt`);
    const done = join(work.folder, `${direction}.done`);
    let db;
    let child;
    try {
      writeMigration(
        work.migrationsDirectory,
        "0001-concurrency.mjs",
        concurrencyMigration({ marker, attempt, done, direction }),
      );
      const migrations = await loadMigrations(work.migrationsDirectory);
      db = createLegacy(work.databasePath);
      if (direction === "down") {
        applyUp({
          db,
          databasePath: work.databasePath,
          migrations,
          backupDirectory: work.backupDirectory,
          env: safeEnv,
        });
      }
      child = startConcurrentContactWriter({
        databasePath: work.databasePath,
        marker,
        attempt,
        done,
        id: `contact-concurrent-${direction}`,
      });
      let childError = "";
      child.stderr.on("data", (chunk) => {
        childError += chunk;
      });
      const result =
        direction === "up"
          ? applyUp({
              db,
              databasePath: work.databasePath,
              migrations,
              backupDirectory: work.backupDirectory,
              env: safeEnv,
            })
          : applyDown({
              db,
              databasePath: work.databasePath,
              migrations,
              backupDirectory: work.backupDirectory,
              env: safeEnv,
            });
      const [exitCode] = await once(child, "exit");
      assert.equal(exitCode, 0, childError);
      assert.equal(existsSync(done), true);
      assert.equal(
        db.prepare("SELECT COUNT(*) AS total FROM contacts").get().total,
        2,
      );
      const backupDb = new DatabaseSync(join(work.backupDirectory, result.backup.file), {
        readOnly: true,
      });
      try {
        assert.equal(
          backupDb.prepare("SELECT COUNT(*) AS total FROM contacts").get().total,
          1,
        );
      } finally {
        backupDb.close();
      }
    } finally {
      if (child && child.exitCode === null) child.kill();
      db?.close();
      rmSync(work.folder, { recursive: true });
    }
  }
});

test("CLI redige paths absolutos inclusive em falhas de backup", () => {
  const work = workspace();
  try {
    const invalidBackupDirectory = join(work.folder, "occupied");
    writeFileSync(invalidBackupDirectory, "file", "utf8");
    const result = spawnSync(
      process.execPath,
      [
        "scripts/db-migrate.mjs",
        "up",
        "--db",
        work.databasePath,
        "--backup-dir",
        invalidBackupDirectory,
      ],
      { encoding: "utf8", env: { ...process.env, ...safeEnv } },
    );
    assert.notEqual(result.status, 0);
    assert.equal(result.stderr.includes(work.databasePath), false);
    assert.equal(result.stderr.includes(invalidBackupDirectory), false);
    assert.match(result.stderr, /Falha ao preparar ou verificar backup pré-migration/);
  } finally {
    rmSync(work.folder, { recursive: true });
  }
});

test("fixture sanitizada não contém domínios reais, segredos ou dados do banco operacional", () => {
  assert.equal(fixtureSql.includes("rhcursos"), false);
  assert.equal(fixtureSql.includes("amazonaws"), false);
  assert.equal(fixtureSql.includes("SEND_ENABLED"), false);
  assert.match(fixtureSql, /example\.invalid/);
});

test("0005 atualiza fixture 0004 preservando ledger, backup e dados protegidos", async () => {
  const work=workspace();
  const db=createLegacy(work.databasePath);
  try {
    const migrations=(await loadMigrations(productionMigrations)).filter(m=>m.id<='0005');
    const prior=migrations.filter(m=>m.id<='0004');
    const options={db,databasePath:work.databasePath,backupDirectory:work.backupDirectory,env:safeEnv};
    applyUp({...options,migrations:prior});
    activateMaintenance(db, 'fixture-owner');
    const priorLedger=db.prepare('SELECT * FROM schema_migrations ORDER BY id').all();
    const protectedBefore=captureProtectedState(db).sha256;
    const {createStoreFromValidatedConnection}=await import('../server/db.mjs');
    await assert.rejects(createStoreFromValidatedConnection(db),/indisponível/);
    const result=applyUp({...options,migrations,backupDirectory:join(work.folder,'upgrade')});
    assert.deepEqual(result.applied,['0005']);
    assert.deepEqual(db.prepare("SELECT * FROM schema_migrations WHERE id<='0004' ORDER BY id").all(),priorLedger);
    assert.equal(captureProtectedState(db).sha256,protectedBefore);
    const backup=new DatabaseSync(join(work.folder,'upgrade',result.backup.file),{readOnly:true});
    try {
      assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.deepEqual(backup.prepare('SELECT * FROM schema_migrations ORDER BY id').all(),priorLedger);
      assert.equal(captureProtectedState(backup).sha256,protectedBefore);
      assert.equal(backup.prepare("SELECT 1 FROM sqlite_master WHERE name='campaign_schedule_intents'").get(),undefined);
    } finally {backup.close();}
    assert.equal(inspectDatabase(db,migrations,safeEnv).databaseValid,true);
  } finally {db.close();rmSync(work.folder,{recursive:true,force:true});}
});


test("ledger recusa NUL, UTF-8 inválido e classe errada em cada TEXT antes de reportar histórico ou migrar", async () => {
  const work=workspace();
  const db=createLegacy(work.databasePath);
  try {
    const migrations=await loadMigrations(productionMigrations);
    const prior=migrations.filter(m=>m.id<='0004');
    const options={db,databasePath:work.databasePath,backupDirectory:work.backupDirectory,env:safeEnv};
    applyUp({...options,migrations:prior});
    activateMaintenance(db,'fixture-owner');
    const original=db.prepare("SELECT rowid,* FROM schema_migrations WHERE id='0004'").get();
    for (const field of ['id','name','checksum','applied_at','description']) {
      for (const variant of ['nul','invalid_utf8','blob']) {
        const expr=variant==='nul' ? `CAST(CAST(${field} AS BLOB)||X'006578747261' AS TEXT)` : variant==='invalid_utf8' ? `CAST(CAST(${field} AS BLOB)||X'80' AS TEXT)` : `CAST(${field} AS BLOB)`;
        db.prepare(`UPDATE schema_migrations SET ${field}=${expr} WHERE rowid=?`).run(original.rowid);
        const saved=db.prepare(`SELECT hex(CAST(${field} AS BLOB)) value FROM schema_migrations WHERE rowid=?`).get(original.rowid).value;
        assert.throws(()=>readAppliedMigrations(db),/Dados de schema_migrations incompatíveis/,`${field} ${variant}`);
        const status=inspectDatabase(db,migrations,safeEnv);
        assert.equal(status.ledgerCompatibility,'incompatible',`${field} ${variant}`);
        assert.equal(status.databaseValid,false); assert.equal(status.readyForMigration,false);
        const backupDirectory=join(work.folder,`blocked-${field}-${variant}`);
        assert.throws(()=>applyUp({...options,migrations,backupDirectory}),/schema_migrations incompatíveis/);
        assert.equal(existsSync(backupDirectory),false);
        assert.equal(db.prepare(`SELECT hex(CAST(${field} AS BLOB)) value FROM schema_migrations WHERE rowid=?`).get(original.rowid).value,saved);
        db.prepare(`UPDATE schema_migrations SET ${field}=? WHERE rowid=?`).run(original[field],original.rowid);
      }
    }
    // A UTF-8 BOM is valid bytes, but must not be silently stripped to make
    // an altered checksum compare equal to its original.
    db.prepare("UPDATE schema_migrations SET checksum=CAST(X'EFBBBF'||CAST(checksum AS BLOB) AS TEXT) WHERE rowid=?").run(original.rowid);
    assert.deepEqual(inspectDatabase(db,migrations,safeEnv).migrations.checksumMismatches,['0004']);
    db.prepare('UPDATE schema_migrations SET checksum=? WHERE rowid=?').run(original.checksum,original.rowid);
    assert.equal(readAppliedMigrations(db).length,4);
    assert.deepEqual(applyUp({...options,migrations,backupDirectory:join(work.folder,'valid-upgrade')}).applied,['0005','0006','0007','0008','0009','0010','0011','0012','0013','0014','0015','0016','0017','0018']);
  } finally {db.close();rmSync(work.folder,{recursive:true,force:true});}
});

test('catálogo do ledger recusa bytes inválidos, BOM e adulteração mesmo após reabertura sem mutar o arquivo', async () => {
  const work=workspace();
  let base=createLegacy(work.databasePath);
  try {
    const migrations=await loadMigrations(productionMigrations);
    applyUp({db:base,databasePath:work.databasePath,migrations:migrations.filter(m=>m.id==='0001'),backupDirectory:work.backupDirectory,env:safeEnv});
    base.close(); base=null;
    const fixture=readFileSync(work.databasePath);
    for (const field of ['type','name','tbl_name','sql']) for (const variant of ['nul','utf8','bom','mismatch']) {
      const path=join(work.folder,`catalog-${field}-${variant}.sqlite`);
      const backupDirectory=join(work.folder,`blocked-${field}-${variant}`);
      writeFileSync(path,fixture);
      let db=new DatabaseSync(path);
      if (db.enableDefensive) db.enableDefensive(false);
      const expr=variant==='nul' ? `CAST(CAST(${field} AS BLOB)||X'006578747261' AS TEXT)` : variant==='utf8' ? `CAST(CAST(${field} AS BLOB)||X'80' AS TEXT)` : variant==='bom' ? `CAST(X'EFBBBF'||CAST(${field} AS BLOB) AS TEXT)` : `${field}||' ' `;
      db.exec(`PRAGMA writable_schema=ON; UPDATE sqlite_schema SET ${field}=${expr} WHERE name='schema_migrations'; PRAGMA writable_schema=OFF`);
      assert.throws(()=>readAppliedMigrations(db),/schema_migrations incompatível/,`${field} ${variant}`);
      db.close(); db=null;
      const before=fileHash(path);
      try { db=new DatabaseSync(path); } catch { db=null; }
      if (db) {
        try {
          assert.throws(()=>readAppliedMigrations(db),undefined,`${field} ${variant}`);
          assert.throws(()=>applyUp({db,databasePath:path,migrations,backupDirectory,env:safeEnv}),undefined,`${field} ${variant}`);
          assert.equal(existsSync(backupDirectory),false);
        } finally {db.close();}
      }
      assert.equal(fileHash(path),before,`${field} ${variant}: arquivo alterado`);
    }
  } finally {base?.close();rmSync(work.folder,{recursive:true,force:true});}
});

test('0006 atualiza 0005 em fixture com backup e ledger preservados; store antigo falha fechado',async()=>{
 const work=workspace(); const db=createLegacy(work.databasePath);
 try {
  const migrations=await loadMigrations(productionMigrations);
  const prior=migrations.filter(m=>m.id<='0005');
  const options={db,databasePath:work.databasePath,backupDirectory:work.backupDirectory,env:safeEnv};
  applyUp({...options,migrations:prior}); activateMaintenance(db,'fixture-owner');
  const before=captureProtectedState(db).sha256;
  const ledger=db.prepare('SELECT * FROM schema_migrations ORDER BY id').all();
  const {createStoreFromValidatedConnection}=await import('../server/db.mjs');
  await assert.rejects(createStoreFromValidatedConnection(db),/indisponível/);
  const result=applyUp({...options,migrations,backupDirectory:join(work.folder,'upgrade-0006')});
  assert.deepEqual(result.applied,['0006','0007','0008','0009','0010','0011','0012','0013','0014','0015','0016','0017','0018']);
  assert.equal(captureProtectedState(db).sha256,before);
  assert.deepEqual(db.prepare("SELECT * FROM schema_migrations WHERE id<='0005' ORDER BY id").all(),ledger);
  const backup=new DatabaseSync(join(work.folder,'upgrade-0006',result.backup.file),{readOnly:true});
  try {assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check,'ok');assert.equal(captureProtectedState(backup).sha256,before);assert.deepEqual(backup.prepare('SELECT * FROM schema_migrations ORDER BY id').all(),ledger);} finally {backup.close();}
  assert.equal(inspectDatabase(db,migrations,safeEnv).databaseValid,true);
 } finally {db.close();rmSync(work.folder,{recursive:true,force:true});}
});

test('0012 preserves historical rows, initializes authenticated queue counters and refuses active staging', async()=>{
 const migrations=(await loadMigrations(productionMigrations)).filter(item=>item.id<='0012'),work=workspace(),db=createLegacy(work.databasePath);
 try {
  const options={db,databasePath:work.databasePath,env:safeEnv,backupDirectory:work.backupDirectory};
  applyUp({...options,migrations:migrations.filter(item=>item.id<='0011')});
  activateMaintenance(db,'fixture-owner');
  const before=captureProtectedState(db),jobs=db.prepare('SELECT * FROM jobs ORDER BY id').all();
  db.exec("UPDATE jobs SET status='staged'");
  assert.throws(()=>applyUp({...options,migrations}),/fila ativa/);
  for(const job of jobs)db.prepare('UPDATE jobs SET status=? WHERE id=?').run(job.status,job.id);
  db.exec('PRAGMA recursive_triggers=OFF');
  const result=applyUp({...options,migrations});assert.deepEqual(result.applied,['0012']);
  assert.equal(db.prepare('PRAGMA recursive_triggers').get().recursive_triggers,1);
  assert.deepEqual(db.prepare('SELECT * FROM jobs ORDER BY id').all(),jobs);
  assert.equal(captureProtectedState(db).sha256,before.sha256);
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_validations').get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_publish_scope').get().n,0);
  db.exec('BEGIN');
  const {auditCampaignQueueCounters}=await import('../server/campaign-queue-counters.mjs');
  assert.equal(auditCampaignQueueCounters(db),true);db.exec('ROLLBACK');
 }finally{if(db.isTransaction)db.exec('ROLLBACK');db.close();rmSync(work.folder,{recursive:true});}
});
