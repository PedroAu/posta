import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { macV2 } from "../server/intake/authenticated-row-multiset-v2.mjs";
import { installOrderedIndexSchemaV2, openOrderedIndexV2, initializeOrderedIndexV2, applyOrderedIndexChangesV2, auditOrderedIndexV2, auditOrderedIndexEntriesV2,
  encodeOrderedTextTupleV2, pageOrderedIndexV2, verifyOrderedIndexPageV2, closeOrderedIndexV2 } from "../server/intake/ordered-index-v2.mjs";

const config = { integrityKey: Buffer.alloc(32, 9), namespace: "ns", indexId: "revision_members_v1", assertFence: () => true, maxEntries: 2000 };
function fixture() {
  const db = new DatabaseSync(":memory:"); db.exec("BEGIN"); installOrderedIndexSchemaV2({ db, assertFence: () => true });
  const index = openOrderedIndexV2({ ...config, db }), root = initializeOrderedIndexV2(index); return { db, index, root };
}
function entry(parts, value = parts.join("|")) {
  const row = Buffer.from(value); return { kind: "insert", key: encodeOrderedTextTupleV2(parts), primaryKey: createHash("sha256").update(row).digest("hex"), row };
}
const query = (prefix = "r", limit = 128) => ({ prefix: encodeOrderedTextTupleV2([prefix]), limit, queryContext: "tenant:t/revision:r" });
function verify(root, q, page) { return verifyOrderedIndexPageV2({ ...config, expected: root, query: q, page }); }
function close(f) { closeOrderedIndexV2(f.index); f.db.close(); }

test('exclusive suffix proves every remaining key and rejects a changed boundary or omitted result',()=>{
 const f=fixture();try{
  const parts=['','a','a\0','a\0b','é','😀'];
  const rows=parts.map(part=>entry(['r',part]));
  f.root=applyOrderedIndexChangesV2(f.index,f.root,rows);
  for(const row of rows){
   const q={...query('r',128),afterExclusive:row.key},page=pageOrderedIndexV2(f.index,f.root,q);
   assert.equal(verify(f.root,q,page),true);
   assert.deepEqual(page.entries.map(item=>item.key),rows.map(item=>item.key).filter(key=>key>row.key).sort());
   assert.equal(page.next,null);
   if(page.entries.length){const missing=structuredClone(page);missing.entries.pop();assert.equal(verify(f.root,q,missing),false);}
   const changedBoundary=row.key===rows[0].key?rows.at(-1).key:rows[0].key;
   assert.equal(verify(f.root,{...q,afterExclusive:changedBoundary},page),false);
  }
  assert.throws(()=>pageOrderedIndexV2(f.index,f.root,{...query(),afterExclusive:encodeOrderedTextTupleV2(['s','x'])}));
  assert.throws(()=>pageOrderedIndexV2(f.index,f.root,{...query(),afterExclusive:rows[0].key,cursor:'forbidden'}));
 }finally{close(f);}
});

test("ordered tuple bytes match SQLite BINARY including Unicode, prefix and NUL without normalization", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE t(a TEXT,b TEXT)");
    const inputs = [["r", ""], ["r", "a"], ["r", "a\0"], ["r", "a\0b"], ["r", "ab"], ["r", "é"], ["r", "e\u0301"], ["r", "😀"], ["r\0", "a"], ["r2", "a"]];
    for (const row of inputs) db.prepare("INSERT INTO t VALUES(?,?)").run(...row);
    const sql = db.prepare("SELECT CAST(a AS BLOB) a,CAST(b AS BLOB) b FROM t ORDER BY a COLLATE BINARY,b COLLATE BINARY").all().map(row => [Buffer.from(row.a).toString("utf8"), Buffer.from(row.b).toString("utf8")]);
    assert.deepEqual([...inputs].sort((a, b) => encodeOrderedTextTupleV2(a).localeCompare(encodeOrderedTextTupleV2(b), "en")), sql);
    assert.notEqual(encodeOrderedTextTupleV2(["é"]), encodeOrderedTextTupleV2(["e\u0301"]));
    assert.throws(() => encodeOrderedTextTupleV2([null])); assert.throws(() => encodeOrderedTextTupleV2(["\ud800"]));
  } finally { db.close(); }
});
test("ordered roots are insertion-order independent, complete pages enumerate only the authenticated tree", () => {
  const a = fixture(), b = fixture();
  try {
    const rows = Array.from({ length: 310 }, (_, i) => entry([i % 9 === 0 ? "other" : "r", String(i).padStart(5, "0")]));
    a.root = applyOrderedIndexChangesV2(a.index, a.root, rows);
    b.root = applyOrderedIndexChangesV2(b.index, b.root, [...rows].reverse());
    assert.deepEqual(a.root, b.root); assert.equal(auditOrderedIndexV2(a.index, a.root), true);
    assert.deepEqual(auditOrderedIndexEntriesV2(a.index, [...rows].reverse()), a.root);
    assert.deepEqual(auditOrderedIndexEntriesV2(b.index, rows), b.root);
    const q = query(), found = []; let cursor;
    do {
      const request = { ...q, cursor }, page = pageOrderedIndexV2(a.index, a.root, request);
      assert.equal(verify(a.root, request, page), true); found.push(...page.entries.map(item => item.key)); cursor = page.next;
    } while (cursor);
    const expected = rows.filter(row => row.key.startsWith(q.prefix)).map(row => row.key).sort();
    assert.deepEqual(found, expected); assert.equal(new Set(found).size, found.length);
    const emptyQuery = query("missing"), empty = pageOrderedIndexV2(a.index, a.root, emptyQuery);
    assert.deepEqual(empty.entries, []); assert.equal(empty.next, null); assert.equal(verify(a.root, emptyQuery, empty), true);
  } finally { close(a); close(b); }
});
test("independent audit checks all business entries and persisted nodes without writing", () => {
  const f = fixture();
  try {
    assert.deepEqual(auditOrderedIndexEntriesV2(f.index, []), f.root);
    const rows = ["a", "a\0", "á", "📬"].map(id => entry(["r", id]));
    f.root = applyOrderedIndexChangesV2(f.index, f.root, rows);
    const changes = () => f.db.prepare("SELECT total_changes() n").get().n;
    const before = changes();
    assert.deepEqual(auditOrderedIndexEntriesV2(f.index, rows), f.root);
    for (const invalid of [rows.slice(1), [...rows, rows[0]], [...rows, entry(["r", "extra"])],
      [{...rows[0], row: Buffer.from("changed")}, ...rows.slice(1)],
      [{...rows[0], kind: "delete"}, ...rows.slice(1)]]) {
      assert.throws(() => auditOrderedIndexEntriesV2(f.index, invalid));
    }
    assert.equal(changes(), before);
    assert.deepEqual(rows[0].row, Buffer.from("r|a"));
    f.db.exec("UPDATE posta_main_v2_index_nodes SET row_image=x'00'");
    assert.throws(() => auditOrderedIndexEntriesV2(f.index, rows));
  } finally { close(f); }
});
test("audit rejects exhausted depth, entry limits and revocation during traversal", () => {
  const f = fixture();
  try {
    const rows = Array.from({length: 8}, (_, i) => entry(["r", String(i)]));
    f.root = applyOrderedIndexChangesV2(f.index, f.root, rows);
    let checks = 0;
    for (const patch of [{maxDepth: 1}, {maxEntries: 7}, {maxKeyBytes: 1}, {maxRowBytes: 1},
      {assertFence: () => ++checks < 12}]) {
      const index = openOrderedIndexV2({...config, db: f.db, ...patch});
      try { assert.throws(() => auditOrderedIndexEntriesV2(index, rows)); }
      finally { closeOrderedIndexV2(index); }
    }
    assert.deepEqual(auditOrderedIndexEntriesV2(f.index, rows), f.root);
  } finally { close(f); }
});
test("page proofs reject omissions, duplicates, substituted leaves, dropped witnesses and cursor changes", () => {
  const f = fixture();
  try {
    f.root = applyOrderedIndexChangesV2(f.index, f.root, Array.from({ length: 20 }, (_, i) => entry(["r", String(i).padStart(3, "0")])));
    const q = query("r", 7), page = pageOrderedIndexV2(f.index, f.root, q);
    assert.equal(verify(f.root, q, page), true);
    const oldBody = JSON.parse(Buffer.from(page.next.split('.')[0], 'base64url').toString());
    assert.equal(oldBody.version, 3); oldBody.version = 2;
    const oldBytes = Buffer.from(JSON.stringify(oldBody));
    const oldCursor = `${oldBytes.toString('base64url')}.${macV2(config.integrityKey, 'posta/main-v2/index-cursor', config.namespace, oldBytes)}`;
    assert.throws(() => pageOrderedIndexV2(f.index, f.root, { ...q, cursor: oldCursor }));
    for (const mutate of [p => p.entries.splice(2, 1), p => p.entries.push(p.entries[0]), p => { p.entries[0].row = "00"; },
      p => { p.proof.left = null; }, p => { p.next = null; }, p => { p.next += "0"; }, p => { p.entries.reverse(); }]) {
      const copy = structuredClone(page); mutate(copy); assert.equal(verify(f.root, q, copy), false);
    }
    assert.throws(() => pageOrderedIndexV2(f.index, f.root, { ...q, queryContext: "other", cursor: page.next }));
    assert.throws(() => pageOrderedIndexV2(f.index, f.root, { ...q, limit: 8, cursor: page.next }));
    const newer = applyOrderedIndexChangesV2(f.index, f.root, [entry(["r", "new"]) ]);
    assert.throws(() => pageOrderedIndexV2(f.index, newer, { ...q, cursor: page.next }), { code: "INDEX_CURSOR_STALE" });
  } finally { close(f); }
});
test("index changes and failed duplicates rollback atomically, unknown orphan and tampered node fail audit", () => {
  const f = fixture();
  try {
    const rows = [entry(["r", "a"]), entry(["r", "b"]), entry(["r", "c"])];
    f.root = applyOrderedIndexChangesV2(f.index, f.root, rows);
    assert.throws(() => applyOrderedIndexChangesV2(f.index, f.root, [entry(["r", "d"]), rows[0]]));
    assert.equal(auditOrderedIndexV2(f.index, f.root), true);
    f.db.exec("SAVEPOINT discard");
    const changed = applyOrderedIndexChangesV2(f.index, f.root, [{ ...rows[1], kind: "delete" }]);
    assert.equal(changed.count, 2); assert.equal(auditOrderedIndexV2(f.index, changed), true);
    f.db.exec("ROLLBACK TO discard; RELEASE discard"); assert.equal(auditOrderedIndexV2(f.index, f.root), true);
    f.db.exec("SAVEPOINT tamper");
    f.db.prepare("UPDATE posta_main_v2_index_nodes SET hash=? WHERE index_id=? AND entry_key=?").run("0".repeat(64), config.indexId, rows[0].key);
    assert.throws(() => auditOrderedIndexV2(f.index, f.root)); f.db.exec("ROLLBACK TO tamper; RELEASE tamper");
    const original = f.db.prepare("SELECT * FROM posta_main_v2_index_nodes LIMIT 1").get();
    f.db.prepare("INSERT INTO posta_main_v2_index_nodes VALUES(?,?,?,?,?,?,?,?,?,?)").run(config.indexId, "ffff", original.primary_key, original.row_image, null, null, "ffff", "ffff", 1, original.hash);
    assert.throws(() => auditOrderedIndexV2(f.index, f.root));
  } finally { close(f); }
});
test("bounded due-date range includes all keys at the cutoff and excludes later dates", () => {
  const f = fixture();
  try {
    const dates = ["2026-12-02T12:00:00.000Z", "2026-12-02T12:00:00.001Z", "2026-12-02T13:00:00.000Z"];
    const rows = [entry(["t", dates[0], "a"]), entry(["t", dates[0], "b"]), entry(["t", dates[1], "a"]), entry(["t", dates[2], "a"]), entry(["u", dates[0], "a"])];
    f.root = applyOrderedIndexChangesV2(f.index, f.root, rows);
    const upper = Buffer.from(encodeOrderedTextTupleV2(["t", dates[0]]), "hex"); upper[upper.length - 1]++;
    const q = { prefix: encodeOrderedTextTupleV2(["t"]), upperExclusive: upper.toString("hex"), limit: 256, queryContext: `tenant:t/cutoff:${dates[0]}` };
    const page = pageOrderedIndexV2(f.index, f.root, q);
    assert.equal(page.entries.length, 2); assert.equal(page.next, null); assert.equal(verify(f.root, q, page), true);
    assert.deepEqual(page.entries.map(row => row.key), rows.slice(0, 2).map(row => row.key));
  } finally { close(f); }
});
