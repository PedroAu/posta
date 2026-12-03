import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { canonicalRowV2, createRowMultisetV2, closeRowMultisetV2 } from "../server/intake/authenticated-row-multiset-v2.mjs";
import { installPersistentRowMultisetSchemaV2, openPersistentRowMultisetV2, initializePersistentRowMultisetV2, applyPersistentRowChangesV2,
  verifyPersistentRowMultisetRowV2, verifyPersistentRowMultisetRowsV2, closePersistentRowMultisetV2 } from "../server/intake/persistent-row-multiset-v2.mjs";
const row = value => canonicalRowV2([{ type: "text", value: Buffer.from(value) }]);
function fixture() {
  const db = new DatabaseSync(":memory:"); db.exec("BEGIN"); installPersistentRowMultisetSchemaV2({ db, assertFence: () => true });
  const options = { db, integrityKey: Buffer.alloc(32, 8), namespace: "proof", tree: "t", assertFence: () => true, maxRows: 200 };
  const tree = openPersistentRowMultisetV2(options), empty = initializePersistentRowMultisetV2(tree);
  const rows = Array.from({ length: 48 }, (_, i) => row(`value-${i % 41}`));
  const root = applyPersistentRowChangesV2(tree, empty, rows.map(value => ({ kind: "insert", row: value })));
  return { db, tree, options, rows, root };
}
test("joint primary proof preserves exact V2 root and multiplicities for present and absent rows", () => {
  const f = fixture(); const memory = createRowMultisetV2({ ...f.options, rows: f.rows });
  try {
    assert.equal(f.root.hash, memory.root);
    const selected = [...f.rows.slice(3, 25), row("absent"), f.rows[3]];
    assert.deepEqual(verifyPersistentRowMultisetRowsV2(f.tree, f.root, selected), selected.map(value => verifyPersistentRowMultisetRowV2(f.tree, f.root, value)));
    assert.throws(() => verifyPersistentRowMultisetRowsV2(f.tree, f.root, Array.from({ length: 257 }, () => f.rows[0])));
  } finally { closeRowMultisetV2(memory); closePersistentRowMultisetV2(f.tree); f.db.close(); }
});
test("omitted or corrupted nonempty frontier cannot be mistaken for an empty subtree", () => {
  const f = fixture(); let other;
  const original = f.db.prepare.bind(f.db);
  try {
    // A SQL point-index omission is simulated without changing the root or
    // source rows. Empty-default reconstruction must still reject the proof.
    f.db.prepare = sql => {
      const statement = original(sql);
      return sql.includes("prefix IN (") ? { all: () => [] } : statement;
    };
    other = openPersistentRowMultisetV2(f.options);
    assert.throws(() => verifyPersistentRowMultisetRowsV2(other, f.root, [f.rows[0]]));
    f.db.prepare = original;
    f.db.exec("SAVEPOINT corrupt");
    f.db.prepare("UPDATE posta_main_v2_tree_nodes SET hash=? WHERE length(prefix)=1").run("0".repeat(64));
    assert.throws(() => verifyPersistentRowMultisetRowsV2(f.tree, f.root, [f.rows[0]]));
    f.db.exec("ROLLBACK TO corrupt; RELEASE corrupt");
    assert.equal(verifyPersistentRowMultisetRowsV2(f.tree, f.root, [f.rows[0]])[0].count, 2);
  } finally { f.db.prepare = original; closePersistentRowMultisetV2(other); closePersistentRowMultisetV2(f.tree); f.db.close(); }
});
