import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { computeSpoolCommitment } from "../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema, verifyManagedSpoolSchema } from "../server/intake/spool-schema.mjs";

function freshFixture() {
  const dir = mkdtempSync(join(tmpdir(), "posta-schema-bytes-"));
  const path = join(dir, "spool.sqlite");
  const db = new DatabaseSync(path);
  db.exec("BEGIN IMMEDIATE");
  initializeManagedSpoolSchema(db);
  db.exec("CREATE TABLE intake_recovery_barrier (installation TEXT PRIMARY KEY, store_id TEXT NOT NULL, store_generation TEXT NOT NULL, policy TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('UNCERTAIN','RECONCILING','CHECKPOINTED')), fence_generation TEXT NOT NULL, last_attempt TEXT NOT NULL, updated_at TEXT NOT NULL)");
  db.exec("COMMIT");
  return { db, path, close() { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function options(db) {
  return { db, installationId: "install-1", storeId: "store-1", generationId: "generation-1", epochId: "epoch-1", policyVersion: "policy-1", integrityKey: Buffer.alloc(32, 1), assertFence() {}, maxRows: 100, maxBytes: 100000 };
}

function verifyInTransaction(db) {
  db.exec("BEGIN");
  try { verifyManagedSpoolSchema(db); }
  finally { db.exec("ROLLBACK"); }
}

// Newer Node releases enable SQLite defensive mode, which intentionally blocks
// writable_schema on their connections. Corrupt only the temporary fixture with
// Python's SQLite connection, then validate it through the actual Node driver.
// This preserves the adversarial test without weakening runtime configuration.
function corruptCatalog(path, sql, params = []) {
  const script = "import json, sqlite3, sys\nwith sqlite3.connect(sys.argv[1]) as db:\n db.execute('PRAGMA writable_schema=ON')\n cursor = db.execute(sys.argv[2], json.loads(sys.argv[3]))\n if cursor.rowcount != 1: raise RuntimeError('fixture mutation did not affect one row')\n";
  const child = spawnSync("python3", ["-c", script, path, sql, JSON.stringify(params)], { encoding: "utf8", timeout: 5000 });
  assert.equal(child.error, undefined, `fixture mutation failed: ${child.error?.message}`);
  assert.equal(child.status, 0, `fixture mutation failed: ${child.stderr}`);
}

test("catalog TEXT rejects NUL and malformed UTF-8 for table, index, barrier and compared metadata, including after reopening", () => {
  const cases = [
    ["intake_spool_intents", "sql", "006576696C"],
    ["intake_spool_intents", "sql", "80"],
    ["intake_material_guard_key_id_uniq", "sql", "006576696C"],
    ["intake_recovery_barrier", "sql", "006576696C"],
    ["intake_spool_intents", "name", "006576696C"],
    ["intake_spool_intents", "type", "00"],
    ["intake_spool_intents", "tbl_name", "80"],
  ];
  for (const [name, column, suffix] of cases) {
    const f = freshFixture();
    try {
      corruptCatalog(f.path, `UPDATE main.sqlite_schema SET "${column}"=CAST(CAST("${column}" AS BLOB)||X'${suffix}' AS TEXT) WHERE name=?`, [name]);
      assert.throws(() => verifyInTransaction(f.db), /managed schema catalog invalid/, `${name}.${column}`);
      f.db.exec("BEGIN");
      try { assert.throws(() => computeSpoolCommitment(options(f.db)), /checkpoint unavailable/); }
      finally { f.db.exec("ROLLBACK"); }
      // SQLite itself may reject a malformed catalog while opening/preparing;
      // otherwise our validator must reject it on the fresh connection.
      assert.throws(() => {
        const reopened = new DatabaseSync(f.path);
        try { verifyInTransaction(reopened); }
        finally { reopened.close(); }
      }, undefined, `reopening ${name}.${column}`);
    } finally { f.close(); }
  }
});

test("NULL SQL cannot hide an extra index or an expected managed definition", () => {
  const f = freshFixture();
  try {
    f.db.exec("CREATE INDEX extra_spool_index ON intake_spool_intents(id)");
    corruptCatalog(f.path, "UPDATE main.sqlite_schema SET sql=NULL WHERE name='extra_spool_index'");
    assert.throws(() => verifyInTransaction(f.db), /managed schema unexpected object/);
  } finally { f.close(); }
  const g = freshFixture();
  try {
    corruptCatalog(g.path, "UPDATE main.sqlite_schema SET sql=NULL WHERE name='intake_spool_intents'");
    assert.throws(() => verifyInTransaction(g.db), /managed schema mismatch/);
  } finally { g.close(); }
});

test("duplicate catalog names fail closed rather than allowing one row to mask another", () => {
  const f = freshFixture();
  try {
    corruptCatalog(f.path, "INSERT INTO main.sqlite_schema(type,name,tbl_name,rootpage,sql) SELECT type,name,tbl_name,rootpage,sql FROM main.sqlite_schema WHERE name='intake_spool_intents'");
    assert.throws(() => verifyInTransaction(f.db), /managed schema duplicate object/);
  } finally { f.close(); }
});
