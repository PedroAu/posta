import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computeSpoolCommitment } from "../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema, verifyManagedSpoolSchema } from "../server/intake/spool-schema.mjs";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "posta-checkpoint-"));
  const db = new DatabaseSync(join(dir, "spool.sqlite"));
  db.exec("BEGIN IMMEDIATE");
  initializeManagedSpoolSchema(db);
  db.exec("COMMIT");
  const key = Buffer.alloc(32, 0x73);
  const options = { db, installationId: "install-1", storeId: "store-1", generationId: "gen-1", epochId: "epoch-1", policyVersion: "policy-1", integrityKey: key, assertFence: () => {}, maxRows: 100, maxBytes: 100000 };
  return { db, key, options, close() { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function snapshot(options) {
  options.db.exec("BEGIN");
  try { return computeSpoolCommitment(options); }
  finally { options.db.exec("ROLLBACK"); }
}

function addIntent(db, id, tenant) {
  db.prepare("INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id, "install-1", tenant, "gen-1", "unsubscribe", "policy-1", Buffer.alloc(32, id.charCodeAt(0)), Buffer.alloc(32, 2), "key-1", "epoch-1", Buffer.alloc(12, 3), Buffer.from("opaque-ciphertext"), Buffer.alloc(16, 4), "2026-11-05T00:00:00.000Z", "pending");
}

test('an async rejecting spool fence is rejected without an unhandled rejection', async () => {
  const f=fixture();
  try {
    f.db.exec('BEGIN IMMEDIATE');
    assert.throws(()=>computeSpoolCommitment({...f.options,assertFence:()=>Promise.reject(new Error('invalid async fence'))}),/checkpoint unavailable/);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.db.isTransaction,true);
    f.db.exec('ROLLBACK');
  } finally {if(f.db.isTransaction) f.db.exec('ROLLBACK');f.close();}
});

test("commitment is deterministic, context-bound and changes on state, rows or guards", () => {
  const f = fixture();
  try {
    addIntent(f.db, "a", "tenant-a");
    addIntent(f.db, "b", "tenant-b");
    f.db.prepare("INSERT INTO intake_nonce_epochs VALUES(?,?,?,?,?,?)").run("install-1", "payload", "epoch-1", Buffer.alloc(4, 1), Buffer.alloc(8, 0), 0);
    const baseline = snapshot(f.options);
    assert.match(baseline.commitment, /^[a-f0-9]{64}$/);
    assert.equal(baseline.version, 2);
    assert.equal(baseline.clean, false);
    assert.deepEqual(snapshot(f.options), baseline);
    assert.notEqual(snapshot({ ...f.options, installationId: "install-2" }).commitment, baseline.commitment);
    assert.notEqual(snapshot({ ...f.options, integrityKey: Buffer.alloc(32, 0x74) }).commitment, baseline.commitment);
    f.db.exec("UPDATE intake_spool_intents SET state='applied' WHERE id='a'");
    assert.notEqual(snapshot(f.options).commitment, baseline.commitment);
    f.db.exec("UPDATE intake_spool_intents SET state='pending' WHERE id='a'");
    assert.equal(snapshot(f.options).commitment, baseline.commitment);
    f.db.exec("DELETE FROM intake_spool_intents WHERE id='b'");
    assert.notEqual(snapshot(f.options).commitment, baseline.commitment);
    addIntent(f.db, "b", "tenant-b");
    f.db.prepare("UPDATE intake_nonce_epochs SET counter=?").run(Buffer.from("0000000000000001", "hex"));
    assert.notEqual(snapshot(f.options).commitment, baseline.commitment);
    assert.equal(f.key[0], 0x73);
  } finally { f.close(); }
});

test("v2 binds exact bytes for every unconstrained TEXT field, including invalid UTF-8 and embedded NUL", () => {
  const f = fixture();
  try {
    addIntent(f.db, "a", "tenant-a");
    f.db.prepare("INSERT INTO intake_spool_conflicts VALUES(?,?)").run(Buffer.alloc(32, 9), "2026-11-05T00:00:00.000Z");
    f.db.prepare("INSERT INTO intake_dedup_key_guards VALUES(?,?,?,?,?)").run("install-1", "dedup", "epoch-1", Buffer.alloc(32, 7), 2);
    f.db.prepare("INSERT INTO intake_material_guards VALUES(?,?,?,?,?)").run("install-1", "payload", "key-1", "epoch-1", Buffer.alloc(32, 8));
    f.db.prepare("INSERT INTO intake_nonce_epochs VALUES(?,?,?,?,?,?)").run("install-1", "payload", "epoch-1", Buffer.alloc(4, 1), Buffer.alloc(8), 0);
    f.db.exec("CREATE TABLE intake_recovery_barrier (installation TEXT PRIMARY KEY, store_id TEXT NOT NULL, store_generation TEXT NOT NULL, policy TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('UNCERTAIN','RECONCILING','CHECKPOINTED')), fence_generation TEXT NOT NULL, last_attempt TEXT NOT NULL, updated_at TEXT NOT NULL)");
    f.db.prepare("INSERT INTO intake_recovery_barrier VALUES(?,?,?,?,?,?,?,?)").run("install-1", "store-1", "gen-1", "policy-1", "UNCERTAIN", "fence-1", "attempt-1", "2026-11-05T00:00:00.000Z");
    const fields = {
      intake_spool_intents: ["id", "installation", "tenant", "generation", "kind", "policy", "key_id", "epoch_id", "created_at"],
      intake_spool_conflicts: ["detected_at"],
      intake_dedup_key_guards: ["installation", "key_id", "epoch_id"],
      intake_material_guards: ["installation", "purpose", "key_id", "epoch_id"],
      intake_nonce_epochs: ["installation", "purpose", "epoch"],
      intake_recovery_barrier: ["installation", "store_id", "store_generation", "policy", "fence_generation", "last_attempt", "updated_at"],
    };
    const pairs = [["80", "81"], ["0061", "0062"], ["610062", "610063"], ["6100", "610000"], ["c3a9", "c3aa"]];
    f.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [table, columns] of Object.entries(fields)) for (const column of columns) for (const [left, right] of pairs) {
        f.db.exec("SAVEPOINT exact_bytes");
        f.db.exec(`UPDATE "${table}" SET "${column}"=CAST(X'${left}' AS TEXT)`);
        assert.equal(f.db.prepare(`SELECT hex(CAST("${column}" AS BLOB)) AS value FROM "${table}"`).get().value, left.toUpperCase());
        const first = computeSpoolCommitment(f.options).commitment;
        f.db.exec(`UPDATE "${table}" SET "${column}"=CAST(X'${right}' AS TEXT)`);
        const second = computeSpoolCommitment(f.options).commitment;
        assert.notEqual(first, second, `${table}.${column}: ${left} versus ${right}`);
        f.db.exec("ROLLBACK TO exact_bytes; RELEASE exact_bytes");
      }
      // State columns have SQL CHECK constraints, and the schema checksum is
      // verified before hashing; malformed TEXT must be rejected instead.
      for (const table of ["intake_spool_intents", "intake_recovery_barrier"]) {
        assert.throws(() => f.db.exec(`UPDATE "${table}" SET state=CAST(X'610062' AS TEXT)`));
      }
      f.db.exec("SAVEPOINT bad_checksum; UPDATE intake_managed_schema SET checksum=CAST(X'610062' AS TEXT)");
      assert.throws(() => computeSpoolCommitment(f.options), /checkpoint unavailable/);
      f.db.exec("ROLLBACK TO bad_checksum; RELEASE bad_checksum");
    } finally { f.db.exec("ROLLBACK"); }
  } finally { f.close(); }
});

test("v2 hashes storage classes separately and rejects REAL values", () => {
  const f = fixture();
  try {
    addIntent(f.db, "a", "tenant-a");
    f.db.exec("UPDATE intake_spool_intents SET policy=CAST(X'61' AS TEXT)");
    const text = snapshot(f.options).commitment;
    f.db.exec("UPDATE intake_spool_intents SET policy=X'61'");
    assert.notEqual(snapshot(f.options).commitment, text);
    // SQLite TEXT affinity coerces numbers; put REAL into a BLOB-affinity
    // column to ensure the snapshot fails rather than using lossy formatting.
    f.db.exec("UPDATE intake_spool_intents SET ciphertext=1.5");
    assert.throws(() => snapshot(f.options), /checkpoint unavailable/);
  } finally { f.close(); }
});

test("schema ledger rejects altered raw checksum bytes, wrong storage classes and wrong integer identities", () => {
  const f = fixture();
  try {
    const original = f.db.prepare("SELECT hex(CAST(checksum AS BLOB)) AS value FROM intake_managed_schema").get().value;
    const cases = [
      `UPDATE intake_managed_schema SET checksum=CAST(X'00${original}' AS TEXT)`,
      `UPDATE intake_managed_schema SET checksum=CAST(X'${original.slice(0, 32)}00${original.slice(32)}' AS TEXT)`,
      `UPDATE intake_managed_schema SET checksum=CAST(X'${original}00' AS TEXT)`,
      `UPDATE intake_managed_schema SET checksum=CAST(X'${original}006576696C' AS TEXT)`,
      `UPDATE intake_managed_schema SET checksum=CAST(X'${original}80' AS TEXT)`,
      `UPDATE intake_managed_schema SET checksum=X'${original}'`,
      "UPDATE intake_managed_schema SET version=X'31'",
      "UPDATE intake_managed_schema SET version=2",
      "UPDATE intake_managed_schema SET singleton=2",
    ];
    f.db.exec("PRAGMA ignore_check_constraints=ON; BEGIN IMMEDIATE");
    try {
      verifyManagedSpoolSchema(f.db);
      for (const sql of cases) {
        f.db.exec("SAVEPOINT tamper");
        f.db.exec(sql);
        assert.throws(() => verifyManagedSpoolSchema(f.db), /managed schema version mismatch/, sql);
        assert.throws(() => computeSpoolCommitment(f.options), /checkpoint unavailable/, sql);
        f.db.exec("ROLLBACK TO tamper; RELEASE tamper");
      }
      verifyManagedSpoolSchema(f.db);
      assert.equal(computeSpoolCommitment(f.options).version, 2);
    } finally { f.db.exec("ROLLBACK; PRAGMA ignore_check_constraints=OFF"); }
  } finally { f.close(); }
});

test("existing transaction, schema, capacity and guard are mandatory and never committed by snapshot", () => {
  const f = fixture();
  try {
    addIntent(f.db, "a", "tenant-a");
    assert.throws(() => computeSpoolCommitment(f.options), /checkpoint unavailable/);
    f.db.exec("BEGIN IMMEDIATE");
    f.db.exec("UPDATE intake_spool_intents SET state='quarantine' WHERE id='a'");
    assert.throws(() => computeSpoolCommitment({ ...f.options, maxRows: 0 }), /checkpoint unavailable/);
    assert.throws(() => computeSpoolCommitment({ ...f.options, maxBytes: 10 }), /checkpoint unavailable/);
    assert.throws(() => computeSpoolCommitment({ ...f.options, assertFence() { throw new Error("secret must not escape"); } }), /^Error: checkpoint unavailable$/);
    assert.throws(() => computeSpoolCommitment({ ...f.options, assertFence() { return Promise.resolve(); } }), /checkpoint unavailable/);
    assert.throws(() => computeSpoolCommitment({ ...f.options, assertFence() { return false; } }), /checkpoint unavailable/);
    assert.equal(f.db.isTransaction, true);
    f.db.exec("ROLLBACK");
    assert.equal(f.db.prepare("SELECT state FROM intake_spool_intents WHERE id='a'").get().state, "pending");
    f.db.exec("CREATE TABLE intake_unexpected(id TEXT)");
    assert.throws(() => snapshot(f.options), /checkpoint unavailable/);
  } finally { f.close(); }
});

test("framed strings and blobs cannot be confused, including after reopening", () => {
  const f = fixture();
  try {
    addIntent(f.db, "a", "tenant-a");
    const baseline = snapshot(f.options).commitment;
    f.db.prepare("UPDATE intake_spool_intents SET ciphertext=? WHERE id='a'").run(Buffer.from("opaque-ciphertext\0"));
    const changed = snapshot(f.options).commitment;
    assert.notEqual(changed, baseline);
    const file = f.db.prepare("PRAGMA database_list").all().find((r) => r.name === "main").file;
    const reopened = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(snapshot({ ...f.options, db: reopened }).commitment, changed); }
    finally { reopened.close(); }
  } finally { f.close(); }
});
