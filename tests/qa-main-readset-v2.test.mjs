import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import { rebuildInstalledMainCheckpointV2, closeMainCheckpointV2 } from "../server/intake/main-checkpoint-v2.mjs";
import { READSET_INDEX_DEFINITIONS_V2, readSetPrefixV2, encodeTypedIndexTupleV2 } from "../server/intake/readset-index-catalogue-v2.mjs";
import { prepareMainCheckpointV2Migration, openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway,
  computeMainCheckpointV2Gateway, beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation,
  pageMainCheckpointV2ReadSet } from "../server/intake/main-checkpoint-v2-gateway.mjs";

const text = value => ({ type: "text", value: Buffer.from(value) });
function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(`BEGIN;
    CREATE TABLE contacts(tenant TEXT,id TEXT,value TEXT);
    CREATE TABLE jobs(id TEXT);
    CREATE TABLE suppressions(tenant TEXT,email TEXT);
    CREATE TABLE sessions(token TEXT,user TEXT);
    CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,purpose_id TEXT,current INTEGER,epoch_id TEXT);
    CREATE TABLE meta(key TEXT UNIQUE,value TEXT);
    CREATE TABLE intake_replay_applied(id TEXT);
    INSERT INTO contacts VALUES('t','a','a'),('t','a','a'),('t','b','b'),('t','c','c');
    INSERT INTO contacts VALUES('t','42','numeric-text');
    INSERT INTO intake_subscription_epochs VALUES('t','a','p',1,'e');
    INSERT INTO sessions VALUES('qa-private-token-42','u1'),('qa-private-token-42','u2'),('qa-private-token-42','u3');
    CREATE TRIGGER qa_meta_insert AFTER INSERT ON meta BEGIN INSERT INTO contacts VALUES('t',NULL,'trigger-'||NEW.value); END;
    CREATE TRIGGER qa_meta_delete AFTER DELETE ON meta BEGIN DELETE FROM contacts WHERE value='trigger-'||OLD.value; END;
    INSERT INTO meta VALUES('active','old');`);
  const target = { db, installationId: "qa", storeId: "main", generationId: "new", epochId: "e", policyVersion: "p",
    integrityKey: Buffer.alloc(32, 79), assertFence: () => true, maxRows: 1000, maxBytes: 1000000, maxNodes: 100000 };
  const source = { ...target, generationId: "old" };
  const migration = prepareMainCheckpointV2Migration({ source, target, expectedSourceCommitment: computeMainCommitment(source).commitment });
  const gateway = openMainCheckpointV2Gateway({ ...target, expectedRoot: migration.root });
  return { db, target, gateway, close() { closeMainCheckpointV2Gateway(gateway); db.close(); } };
}
const root = f => computeMainCheckpointV2Gateway(f.gateway).commitment;
const read = (f, indexId, cells, extra = {}) => pageMainCheckpointV2ReadSet(f.gateway, { expectedGlobalRoot: root(f), indexId, cells, ...extra });
function mutate(f, sql) { beginMainCheckpointV2Mutation(f.gateway, root(f)); f.db.exec(sql); finishMainCheckpointV2Mutation(f.gateway); }
function oracle(f) { const rebuilt = rebuildInstalledMainCheckpointV2(f.target); try { assert.equal(root(f), rebuilt.root); } finally { closeMainCheckpointV2(rebuilt); } }

test("QA a final continuation page does not prove whole-set uniqueness", () => {
  const f = fixture();
  try {
    let cursor, total = 0, pages = 0, page;
    do {
      page = read(f, "read_sessions_token_v1", [text("qa-private-token-42")], { limit: 1, cursor });
      assert.equal(page.complete, false, "a one-row continuation must not certify uniqueness of three session rows");
      total += page.cardinality; pages++; cursor = page.nextCursor;
      if (cursor) {
        const decoded = Buffer.from(cursor, "base64url").toString();
        assert.ok(!decoded.includes("qa-private-token-42"));
        assert.ok(!decoded.includes(Buffer.from("qa-private-token-42").toString("hex")));
      }
    } while (cursor);
    assert.equal(page.rangeExhausted, true); assert.equal(total, 3); assert.equal(pages, 3);
    const whole = read(f, "read_sessions_token_v1", [text("qa-private-token-42")]);
    assert.equal(whole.complete, true); assert.equal(whole.cardinality, 3);
    assert.equal(read(f, "read_sessions_token_v1", [text("absent")]).cardinality, 0);
    assert.throws(() => read(f, "read_users_id_v1", [text("absent")]), "missing table is unavailable, not proven absence");
  } finally { f.close(); }
});

test("QA duplicate count changes invalidate read-set continuation while unrelated tables do not", () => {
  const f = fixture();
  try {
    const first = read(f, "read_contacts_scope_v1", [text("t")], { limit: 1 });
    const before = root(f);
    mutate(f, "INSERT INTO sessions VALUES('different-token','u4')");
    const next = read(f, "read_contacts_scope_v1", [text("t")], { limit: 1, cursor: first.nextCursor });
    assert.equal(first.indexRoot, next.indexRoot);
    assert.equal(first.primaryRoot, next.primaryRoot);
    assert.notEqual(root(f), before);
    assert.throws(() => read(f, "read_contacts_scope_v1", [text("t")], { expectedGlobalRoot: before }));
    mutate(f, "DELETE FROM contacts WHERE rowid=(SELECT rowid FROM contacts WHERE id='a' LIMIT 1)");
    const after = read(f, "read_contacts_scope_v1", [text("t")], { limit: 1 });
    assert.equal(after.indexRoot, first.indexRoot, "distinct row entries do not change when only count changes");
    assert.notEqual(after.primaryRoot, first.primaryRoot);
    assert.throws(() => read(f, "read_contacts_scope_v1", [text("t")], { limit: 1, cursor: first.nextCursor }));
    oracle(f);
  } finally { f.close(); }
});

test("QA REPLACE implicit deletion and nested trigger fanout preserve NULL rows and rollback", () => {
  const f = fixture();
  try {
    const original = root(f); f.db.exec("SAVEPOINT replacement");
    mutate(f, "INSERT OR REPLACE INTO meta VALUES('active','new')");
    const items = read(f, "read_contacts_scope_v1", [text("t")]).items;
    const nullRows = items.filter(item => item.cells.find(cell => cell.name === "id").type === "null");
    assert.equal(nullRows.length, 1);
    assert.equal(Buffer.from(nullRows[0].cells.find(cell => cell.name === "value").value).toString(), "trigger-new");
    assert.equal(read(f, "read_meta_key_v1", [text("active")]).cardinality, 1); oracle(f);
    f.db.exec("ROLLBACK TO replacement; RELEASE replacement");
    assert.equal(root(f), original); oracle(f);
    const restored = read(f, "read_contacts_scope_v1", [text("t")]).items;
    assert.ok(restored.some(item => item.cells.some(cell => cell.name === "value" && Buffer.from(cell.value).toString() === "trigger-old")));
  } finally { f.close(); }
});

test("QA typed key framing is injective and session equality keys are bound to key and scope", () => {
  const values = ["", "a", "a\0", "a\0b", "\0", "é", "e\u0301", "😀"];
  const tuples = [];
  for (const a of values) for (const b of values) tuples.push([text(a), text(b)]);
  assert.equal(new Set(tuples.map(encodeTypedIndexTupleV2)).size, tuples.length);
  assert.notEqual(encodeTypedIndexTupleV2([text("")]), encodeTypedIndexTupleV2([{ type: "null", value: null }]));
  assert.notEqual(encodeTypedIndexTupleV2([text("42")]), encodeTypedIndexTupleV2([{ type: "integer", value: Buffer.from("42") }]));
  const definition = { ...READSET_INDEX_DEFINITIONS_V2.find(def => def.id === "read_sessions_token_v1"), columns: [{ name: "token", type: "TEXT" }], positions: [0] };
  const args = { key: Buffer.alloc(32, 1), scope: "scope-a", definition, cells: [text("qa-private-token-42")], equality: true };
  const key = readSetPrefixV2(args);
  assert.notEqual(key, readSetPrefixV2({ ...args, key: Buffer.alloc(32, 2) }));
  assert.notEqual(key, readSetPrefixV2({ ...args, scope: "scope-b" }));
  assert.ok(!key.includes(Buffer.from("qa-private-token-42").toString("hex")));
});

test("QA SQL affinity cannot turn a matching equality into authenticated absence", () => {
  const f = fixture();
  try {
    const cases = [
      { index: "read_contacts_scope_v1", cells: [text("t"), { type: "integer", value: Buffer.from("42") }],
        sql: "SELECT count(*) n FROM contacts WHERE tenant='t' AND id=?", value: 42n },
      { index: "read_epochs_scope_v1", cells: [text("t"), text("a"), text("p"), text("1")],
        sql: "SELECT count(*) n FROM intake_subscription_epochs WHERE tenant='t' AND contact='a' AND purpose_id='p' AND current=?", value: "1" },
    ];
    for (const example of cases) {
      const expected = f.db.prepare(example.sql).get(example.value).n;
      assert.equal(expected, 1);
      let page;
      try { page = read(f, example.index, example.cells); }
      catch (error) { assert.match(error.message, /indisponível/); continue; }
      assert.equal(page.complete, true);
      assert.equal(page.cardinality, expected, "a refused incompatible input is safe; a complete empty proof is not SQL-equivalent");
    }
  } finally { f.close(); }
});
