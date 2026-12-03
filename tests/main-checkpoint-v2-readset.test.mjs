import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import { rebuildInstalledMainCheckpointV2, closeMainCheckpointV2 } from "../server/intake/main-checkpoint-v2.mjs";
import { encodeTypedIndexTupleV2, sqliteNoCaseIndexCellV2 } from "../server/intake/readset-index-catalogue-v2.mjs";
import { prepareMainCheckpointV2Migration, openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway, beginMainCheckpointV2Mutation,
  finishMainCheckpointV2Mutation, computeMainCheckpointV2Gateway, pageMainCheckpointV2ReadSet } from "../server/intake/main-checkpoint-v2-gateway.mjs";
const text = value => ({ type: "text", value: Buffer.from(value) });
const integer = value => ({ type: "integer", value: Buffer.from(String(value)) });
function fixture() {
  const db = new DatabaseSync(":memory:"); db.exec(`BEGIN;
    CREATE TABLE contacts(tenant TEXT,id TEXT,value BLOB);
    CREATE TABLE jobs(id INTEGER); CREATE TABLE suppressions(tenant TEXT,email TEXT);
    CREATE TABLE intake_replay_applied(id TEXT); CREATE TABLE sessions(token TEXT,user TEXT,expires TEXT);
    INSERT INTO contacts VALUES('t',NULL,x'ff'),('t',NULL,x'ff'),('t','a',x'00'),('t','a',x'00');
    INSERT INTO jobs VALUES(-10),(-2),(0),(2),(10);
    INSERT INTO sessions VALUES('super-secret-token','u','future');`);
  for (const email of ["A\0b", "a\0c", "A", "É", "é"]) db.prepare("INSERT INTO suppressions VALUES('t',?)").run(email);
  const target = { db, installationId: "i", storeId: "main", generationId: "new", epochId: "e", policyVersion: "p", integrityKey: Buffer.alloc(32, 5), assertFence: () => true, maxRows: 1000, maxBytes: 1000000, maxNodes: 100000 };
  const source = { ...target, generationId: "old" }, migration = prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment: computeMainCommitment(source).commitment });
  const gateway = openMainCheckpointV2Gateway({ ...target, expectedRoot: migration.root });
  return { db, target, gateway, close() { closeMainCheckpointV2Gateway(gateway); db.close(); } };
}
const root = f => computeMainCheckpointV2Gateway(f.gateway).commitment;
const read = (f, indexId, cells, extra = {}) => pageMainCheckpointV2ReadSet(f.gateway, { expectedGlobalRoot: root(f), indexId, cells, ...extra });
function oracle(f) { const rebuilt = rebuildInstalledMainCheckpointV2(f.target); try { assert.equal(rebuilt.root, root(f)); } finally { closeMainCheckpointV2(rebuilt); } }
test("read-set proves NULL rows, multiplicity, absence and duplicate count transitions with rollback", () => {
  const f = fixture();
  try {
    const all = read(f, "read_contacts_scope_v1", [text("t")]); assert.equal(all.cardinality, 4); assert.equal(all.items.length, 2);
    assert.equal(read(f, "read_contacts_scope_v1", [text("t"), text("a")]).cardinality, 2);
    assert.equal(read(f, "read_contacts_scope_v1", [text("t"), text("absent")]).cardinality, 0);
    assert.throws(() => read(f, "read_contacts_scope_v1", [text("t"), { type: "null", value: null }]));
    const initial = root(f); f.db.exec("SAVEPOINT change"); beginMainCheckpointV2Mutation(f.gateway, initial);
    f.db.exec("DELETE FROM contacts WHERE rowid=(SELECT rowid FROM contacts WHERE id='a' LIMIT 1)"); finishMainCheckpointV2Mutation(f.gateway);
    assert.equal(read(f, "read_contacts_scope_v1", [text("t"), text("a")]).cardinality, 1); oracle(f);
    beginMainCheckpointV2Mutation(f.gateway, root(f)); f.db.exec("DELETE FROM contacts WHERE id='a'"); finishMainCheckpointV2Mutation(f.gateway);
    assert.equal(read(f, "read_contacts_scope_v1", [text("t"), text("a")]).cardinality, 0); oracle(f);
    f.db.exec("ROLLBACK TO change; RELEASE change"); assert.equal(root(f), initial);
    assert.equal(read(f, "read_contacts_scope_v1", [text("t"), text("a")]).cardinality, 2); oracle(f);
  } finally { f.close(); }
});
test("NOCASE equality matches SQLite ASCII, Unicode and embedded NUL semantics", () => {
  const f = fixture();
  try {
    for (const query of ["a", "A\0z", "a\0long", "É", "é", "absent"]) {
      const expected = f.db.prepare("SELECT count(*) n FROM suppressions WHERE tenant='t' AND email=? COLLATE NOCASE").get(query).n;
      const actual = read(f, "read_suppressions_email_v1", [text("t"), text(query)]);
      assert.equal(actual.cardinality, expected, JSON.stringify(query)); assert.equal(actual.complete, true);
    }
    const values = ["", "A", "a", "É", "é", "A\0x", "a\0y", "b\0x", "a\0xx", "\0ab", "\0cd"];
    for (const a of values) for (const b of values) {
      const equal = f.db.prepare("SELECT ?=? COLLATE NOCASE eq").get(a, b).eq === 1;
      assert.equal(encodeTypedIndexTupleV2([sqliteNoCaseIndexCellV2(text(a))]) === encodeTypedIndexTupleV2([sqliteNoCaseIndexCellV2(text(b))]), equal);
    }
    const folded = sqliteNoCaseIndexCellV2(text("a"));
    assert.notEqual(encodeTypedIndexTupleV2([folded]), encodeTypedIndexTupleV2([{ type: "blob", value: folded.value }]));
  } finally { f.close(); }
});
test("typed integers sort numerically, token index conceals plaintext and rows remain physically verified", () => {
  const values = [-(1n << 63n), -10n, -2n, 0n, 2n, 10n, (1n << 63n) - 1n];
  assert.deepEqual([...values].reverse().sort((a, b) => encodeTypedIndexTupleV2([integer(a)]).localeCompare(encodeTypedIndexTupleV2([integer(b)]))), values);
  const f = fixture();
  try {
    const page = read(f, "read_sessions_token_v1", [text("super-secret-token")]); assert.equal(page.cardinality, 1);
    for (const entry of f.db.prepare("SELECT entry_key FROM posta_main_v2_index_nodes WHERE index_id='read_sessions_token_v1'").all()) assert.ok(!entry.entry_key.includes(Buffer.from("super-secret-token").toString("hex")));
    assert.equal(read(f, "read_sessions_token_v1", [text("other-token")]).cardinality, 0);
    const ddl = f.db.prepare("SELECT sql FROM sqlite_schema WHERE name='posta_v2_capture_update_sessions'").get().sql;
    f.db.exec("DROP TRIGGER posta_v2_capture_update_sessions; UPDATE sessions SET user='attacker'"); f.db.exec(ddl);
    assert.throws(() => read(f, "read_sessions_token_v1", [text("super-secret-token")]));
  } finally { f.close(); }
});
