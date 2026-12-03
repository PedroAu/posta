import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import { loadMigrations } from "../server/migrations/runner.mjs";
import { canonicalRowV2, createRowMultisetV2, closeRowMultisetV2,
  proveRowMultisetV2, verifyRowMultisetV2 } from "../server/intake/authenticated-row-multiset-v2.mjs";
import { rebuildMainCheckpointV2, proveMainCheckpointV2Row,
  verifyMainCheckpointV2Row, closeMainCheckpointV2 } from "../server/intake/main-checkpoint-v2.mjs";

const key = Buffer.alloc(32, 7);
const text = value => ({ type: "text", value: Buffer.from(value) });
const nil = { type: "null", value: null };
function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec("BEGIN; CREATE TABLE contacts(id TEXT PRIMARY KEY,v TEXT); CREATE TABLE jobs(id TEXT PRIMARY KEY); CREATE TABLE suppressions(email TEXT); CREATE TABLE intake_replay_applied(id TEXT); CREATE TABLE duplicate_rows(v BLOB,g TEXT GENERATED ALWAYS AS (hex(v)) VIRTUAL); CREATE TABLE schema_migrations(id TEXT PRIMARY KEY)");
  return { db, installationId: "installation", storeId: "main", generationId: "generation", epochId: "epoch", policyVersion: "policy", integrityKey: key,
    assertFence: () => true, maxRows: 10000, maxBytes: 1000000, maxNodes: 100000 };
}
test("V2 preserves NULL primary keys, physical duplicates, generated columns and V1 source identity", () => {
  const options = fixture();
  try {
    options.db.exec("INSERT INTO contacts VALUES(NULL,'a'),(NULL,'a'); INSERT INTO duplicate_rows(v) VALUES(x'00ff'),(x'00ff'); INSERT INTO schema_migrations VALUES('0010')");
    const checkpoint = rebuildMainCheckpointV2(options);
    assert.equal(checkpoint.v1Commitment, computeMainCommitment(options).commitment);
    assert.equal(checkpoint.rowCount, 5);
    assert.equal(checkpoint.tables.find(t => t.name === "contacts").distinct, 1);
    assert.equal(checkpoint.tables.find(t => t.name === "duplicate_rows").count, 2);
    assert.equal(checkpoint.tables.find(t => t.name === "schema_migrations").count, 1);
    for (const [table, cells, count] of [["contacts", [nil, text("a")], 2], ["contacts", [nil, text("absent")], 0],
      ["duplicate_rows", [{ type: "blob", value: Buffer.from([0, 255]) }, text("00FF")], 2]]) {
      const proof = proveMainCheckpointV2Row(checkpoint, table, cells);
      assert.equal(proof.row.count, count);
      assert.equal(verifyMainCheckpointV2Row({ ...options, root: checkpoint.root, table, cells, proof }), true);
    }
    closeMainCheckpointV2(checkpoint);
    assert.throws(() => proveMainCheckpointV2Row(checkpoint, "contacts", [nil, text("a")]));
    assert.deepEqual(key, Buffer.alloc(32, 7));
  } finally { options.db.close(); }
});
test("V2 is independent of row order/rowid and changes on multiplicity, schema, migration ledger or context", () => {
  const options = fixture(); const checkpoints = [];
  const capture = (override = {}) => { const c = rebuildMainCheckpointV2({ ...options, ...override }); checkpoints.push(c); return c; };
  try {
    options.db.exec("INSERT INTO contacts VALUES('b','second'),('a','first')");
    const original = capture();
    options.db.exec("DELETE FROM contacts; INSERT INTO contacts VALUES('a','first'),('b','second')");
    assert.equal(capture().root, original.root);
    options.db.exec("SAVEPOINT modification; INSERT INTO contacts VALUES(NULL,'first')");
    assert.notEqual(capture().root, original.root);
    options.db.exec("ROLLBACK TO modification; RELEASE modification");
    assert.equal(capture().root, original.root);
    options.db.exec("INSERT INTO schema_migrations VALUES('0010')");
    assert.notEqual(capture().root, original.root);
    options.db.exec("DELETE FROM schema_migrations; CREATE INDEX contacts_v ON contacts(v)");
    assert.notEqual(capture().root, original.root);
    options.db.exec("DROP INDEX contacts_v");
    assert.equal(capture().root, original.root);
    assert.notEqual(capture({ epochId: "different" }).root, original.root);
  } finally { for (const checkpoint of checkpoints) closeMainCheckpointV2(checkpoint); options.db.close(); }
});
test("V2 rejects proof tampering, substitution, absent-row claims and wrong external root", () => {
  const options = fixture(); let checkpoint;
  try {
    options.db.exec("INSERT INTO contacts VALUES(NULL,'a'),(NULL,'a'),('b','b')");
    checkpoint = rebuildMainCheckpointV2(options);
    const cells = [nil, text("a")], proof = proveMainCheckpointV2Row(checkpoint, "contacts", cells);
    const verify = (value, overrides = {}) => verifyMainCheckpointV2Row({ ...options, root: checkpoint.root, table: "contacts", cells, proof: value, ...overrides });
    for (const mutate of [p => { p.row.count = 1; }, p => { p.row.count = 0; }, p => { p.row.siblings[0].hash = "0".repeat(64); },
      p => { p.row.siblings.pop(); }, p => { p.schema = "0".repeat(64); }, p => { p.tables.reverse(); }, p => { p.tables[0].count++; }]) {
      const copy = structuredClone(proof); mutate(copy); assert.equal(verify(copy), false);
    }
    assert.equal(verify(proof, { table: "jobs" }), false);
    assert.equal(verify(proof, { cells: [nil, text("other")] }), false);
    assert.equal(verify(proof, { root: "0".repeat(64) }), false);
    assert.equal(verify(proof, { integrityKey: Buffer.alloc(32, 8) }), false);
    assert.equal(verify(proof, { generationId: "other" }), false);
  } finally { closeMainCheckpointV2(checkpoint); options.db.close(); }
});
test("V2 requires transaction, full V1 acceptance, capacity and synchronous continuous fence", () => {
  const options = fixture();
  try {
    options.db.exec("INSERT INTO contacts VALUES('x','y')");
    assert.throws(() => rebuildMainCheckpointV2({ ...options, maxRows: 0 }));
    assert.throws(() => rebuildMainCheckpointV2({ ...options, maxBytes: 1 }));
    assert.throws(() => rebuildMainCheckpointV2({ ...options, maxNodes: 1 }));
    assert.throws(() => rebuildMainCheckpointV2({ ...options, assertFence: () => false }));
    assert.throws(() => rebuildMainCheckpointV2({ ...options, assertFence: async () => true }));
    let checks = 0;
    assert.throws(() => rebuildMainCheckpointV2({ ...options, assertFence: () => ++checks < 15 }));
    options.db.exec("CREATE TABLE unsupported(v REAL); INSERT INTO unsupported VALUES(1.5)");
    assert.throws(() => computeMainCommitment(options)); assert.throws(() => rebuildMainCheckpointV2(options));
    options.db.exec("ROLLBACK"); assert.throws(() => rebuildMainCheckpointV2(options));
  } finally { options.db.close(); }
});
test("V2 reconstruction covers the actual 0010 catalogue including all 96 triggers", async () => {
  const options = fixture(); options.db.exec("ROLLBACK; BEGIN"); let checkpoint;
  try {
    for (const migration of (await loadMigrations()).filter(value => value.id <= "0010")) migration.up(options.db);
    assert.equal(options.db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='trigger'").get().n, 96);
    checkpoint = rebuildMainCheckpointV2(options);
    assert.equal(checkpoint.tableCount, 30);
    assert.equal(checkpoint.v1Commitment, computeMainCommitment(options).commitment);
    const proof = proveMainCheckpointV2Row(checkpoint, "sessions", [text("none"), text("none"), { type: "integer", value: Buffer.from("1") }]);
    assert.equal(proof.row.count, 0);
    assert.equal(verifyMainCheckpointV2Row({ ...options, root: checkpoint.root, table: "sessions", cells: [text("none"), text("none"), { type: "integer", value: Buffer.from("1") }], proof }), true);
  } finally { closeMainCheckpointV2(checkpoint); options.db.close(); }
});
test("V2 exact absence and membership proofs round-trip randomized multisets with typed values", () => {
  const rows = Array.from({ length: 32 }, (_, i) => canonicalRowV2([text(String((i * 13) % 19)), { type: "integer", value: Buffer.from(String(i % 4)) }]));
  const config = { integrityKey: key, namespace: "test", assertFence: () => true };
  const a = createRowMultisetV2({ ...config, rows }), b = createRowMultisetV2({ ...config, rows: [...rows].reverse() });
  try {
    assert.equal(a.root, b.root);
    for (const row of [...rows, canonicalRowV2([nil])]) {
      const proof = proveRowMultisetV2(a, row);
      assert.equal(proof.count, rows.filter(value => value.equals(row)).length);
      assert.equal(verifyRowMultisetV2({ ...config, root: a.root, count: a.count, canonicalRow: row, proof }), true);
    }
    assert.notDeepEqual(canonicalRowV2([text("1")]), canonicalRowV2([{ type: "integer", value: Buffer.from("1") }]));
  } finally { closeRowMultisetV2(a); closeRowMultisetV2(b); }
});
