import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { canonicalRowV2, createRowMultisetV2, closeRowMultisetV2 } from "../server/intake/authenticated-row-multiset-v2.mjs";
import { installPersistentRowMultisetSchemaV2, openPersistentRowMultisetV2, initializePersistentRowMultisetV2,
  applyPersistentRowChangesV2, verifyPersistentRowMultisetRowsV2, closePersistentRowMultisetV2 } from "../server/intake/persistent-row-multiset-v2.mjs";

const row = value => canonicalRowV2([{ type: "blob", value: Buffer.from(value) }]);
function fixture() {
  const db = new DatabaseSync(":memory:"); db.exec("BEGIN");
  let admitted = true;
  const options = { db, integrityKey: Buffer.alloc(32, 117), namespace: "qa-multiproof", tree: "qa", assertFence: () => admitted, maxRows: 1000 };
  installPersistentRowMultisetSchemaV2(options);
  const tree = openPersistentRowMultisetV2(options), empty = initializePersistentRowMultisetV2(tree);
  const rows = Array.from({ length: 60 }, (_, i) => row(`row-${i % 43}\0\xff`));
  const root = applyPersistentRowChangesV2(tree, empty, rows.map(row => ({ kind: "insert", row })));
  return { db, options, tree, rows, root, revoke() { admitted = false; }, close() { closePersistentRowMultisetV2(tree); db.close(); } };
}

test("QA joint proof spans bounded IN batches and preserves repeated requests and absence", () => {
  const f = fixture(), original = f.db.prepare.bind(f.db), batches = [];
  const memory = createRowMultisetV2({ ...f.options, rows: f.rows });
  try {
    assert.equal(memory.root, f.root.hash);
    f.db.prepare = sql => {
      const stmt = original(sql);
      if (!sql.includes("prefix IN (")) return stmt;
      return { all(...params) { batches.push(params.length - 1); return stmt.all(...params); } };
    };
    const selected = [...f.rows.slice(0, 32), row("absent"), f.rows[0], row("absent"), f.rows[42]];
    const proof = verifyPersistentRowMultisetRowsV2(f.tree, f.root, selected);
    assert.deepEqual(proof.map(item => item.count), selected.map(candidate => f.rows.filter(value => value.equals(candidate)).length));
    assert.ok(batches.length > 1);
    assert.ok(batches.every(size => size > 0 && size <= 512));
    assert.ok(Object.isFrozen(proof) && proof.every(Object.isFrozen));
    assert.throws(() => verifyPersistentRowMultisetRowsV2(f.tree, f.root, Array.from({ length: 257 }, () => f.rows[0])));
  } finally { f.db.prepare = original; closeRowMultisetV2(memory); f.close(); }
});

test("QA missing one nonempty frontier, forged count and revoked fence fail closed", () => {
  for (const attack of ["omit", "count", "fence"]) {
    const f = fixture(), original = f.db.prepare.bind(f.db); let attacked = false;
    try {
      f.db.prepare = sql => {
        const stmt = original(sql);
        if (!sql.includes("prefix IN (")) return stmt;
        return { all(...params) {
          const nodes = stmt.all(...params);
          if (!attacked && nodes.length) {
            attacked = true;
            if (attack === "omit") return nodes.slice(1);
            if (attack === "count") return [{ ...nodes[0], row_count: nodes[0].row_count + 1 }, ...nodes.slice(1)];
            f.revoke();
          }
          return nodes;
        } };
      };
      assert.throws(() => verifyPersistentRowMultisetRowsV2(f.tree, f.root, [f.rows[0], row("missing")]), attack);
      assert.equal(attacked, true);
    } finally { f.db.prepare = original; f.close(); }
  }
});

test("QA primary substitution and stale roots reject; rollback restores the exact proof", () => {
  const f = fixture();
  try {
    f.db.exec("SAVEPOINT corrupt");
    f.db.prepare("UPDATE posta_main_v2_tree_rows SET row_image=? WHERE tree=? AND row_image=?").run(row("substitute"), "qa", f.rows[0]);
    assert.throws(() => verifyPersistentRowMultisetRowsV2(f.tree, f.root, [f.rows[0]]));
    f.db.exec("ROLLBACK TO corrupt; RELEASE corrupt; SAVEPOINT mutation");
    const next = applyPersistentRowChangesV2(f.tree, f.root, [{ kind: "delete", row: f.rows[0] }]);
    assert.throws(() => verifyPersistentRowMultisetRowsV2(f.tree, f.root, [f.rows[0]]));
    assert.equal(verifyPersistentRowMultisetRowsV2(f.tree, next, [f.rows[0]])[0].count, 1);
    f.db.exec("ROLLBACK TO mutation; RELEASE mutation");
    assert.throws(() => verifyPersistentRowMultisetRowsV2(f.tree, next, [f.rows[0]]));
    assert.equal(verifyPersistentRowMultisetRowsV2(f.tree, f.root, [f.rows[0]])[0].count, 2);
  } finally { f.close(); }
});
