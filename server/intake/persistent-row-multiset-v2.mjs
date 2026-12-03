// SQLite-backed sparse tree. All changes stay in the caller's transaction;
// no authoritative root is retained in JavaScript across rollback/commit.
import { randomUUID } from "node:crypto";
import { macV2 } from "./authenticated-row-multiset-v2.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";

export const ROW_MULTISET_V2_SQL = Object.freeze({
  posta_main_v2_tree_roots: "CREATE TABLE posta_main_v2_tree_roots(tree TEXT PRIMARY KEY,namespace TEXT NOT NULL,hash TEXT NOT NULL,row_count INTEGER NOT NULL,distinct_count INTEGER NOT NULL) WITHOUT ROWID",
  posta_main_v2_tree_rows: "CREATE TABLE posta_main_v2_tree_rows(tree TEXT NOT NULL,row_key TEXT NOT NULL,row_image BLOB NOT NULL,row_count INTEGER NOT NULL,PRIMARY KEY(tree,row_key)) WITHOUT ROWID",
  posta_main_v2_tree_nodes: "CREATE TABLE posta_main_v2_tree_nodes(tree TEXT NOT NULL,prefix TEXT NOT NULL,hash TEXT NOT NULL,row_count INTEGER NOT NULL,PRIMARY KEY(tree,prefix)) WITHOUT ROWID",
});
const states = new WeakMap();
const hashPattern = /^[0-9a-f]{64}$/;
const fail = () => { throw new Error("Árvore persistente V2 indisponível."); };
const bits = key => [...key].map(n => Number.parseInt(n, 16).toString(2).padStart(4, "0")).join("");
const nodeValid = node => node && hashPattern.test(node.hash) && Number.isSafeInteger(node.count) && node.count >= 0;
function same(a, b) { return a.hash === b.hash && a.count === b.count; }
function empty(state, depth) {
  if (!state.emptyHashes.has(depth)) state.emptyHashes.set(depth, Object.freeze({ hash: macV2(state.key, "posta/main-v2/empty", state.namespace, String(depth)), count: 0 }));
  return state.emptyHashes.get(depth);
}
function branch(state, prefix, left, right) {
  const count = left.count + right.count;
  if (!Number.isSafeInteger(count)) fail();
  return count ? { count, hash: macV2(state.key, "posta/main-v2/branch", state.namespace, prefix, left.hash, String(left.count), right.hash, String(right.count)) } : empty(state, prefix.length);
}
function leaf(state, key, row, count) { return count ? { count, hash: macV2(state.key, "posta/main-v2/leaf", state.namespace, key, row, String(count)) } : empty(state, 256); }
export function assertPersistentRowMultisetSchemaV2(db) {
  for (const [name, sql] of Object.entries(ROW_MULTISET_V2_SQL)) {
    const row = db.prepare("SELECT type,sql FROM main.sqlite_schema WHERE name=?").get(name);
    if (row?.type !== "table" || row.sql !== sql) fail();
  }
  return true;
}
export function installPersistentRowMultisetSchemaV2({ db, assertFence }) {
  requireSynchronousGuard(assertFence(), "Árvore persistente V2 indisponível.");
  if (db.isTransaction !== true) fail();
  for (const [name, sql] of Object.entries(ROW_MULTISET_V2_SQL)) {
    if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name=?").get(name)) fail();
    db.exec(sql);
  }
  assertPersistentRowMultisetSchemaV2(db);
}
function stateFor(capability) {
  const state = states.get(capability); if (!state || state.closed) fail();
  requireSynchronousGuard(state.assertFence(), "Árvore persistente V2 indisponível.");
  if (state.db.isTransaction !== true) fail();
  return state;
}
export function openPersistentRowMultisetV2({ db, integrityKey, namespace, tree, assertFence, maxRows = 100000, maxRowBytes = 1000000 }) {
  if (!db || !(integrityKey instanceof Uint8Array) || integrityKey.byteLength !== 32 || typeof namespace !== "string" ||
    !namespace || Buffer.byteLength(namespace) > 1024 || typeof tree !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(tree) || typeof assertFence !== "function" ||
    ![maxRows, maxRowBytes].every(n => Number.isSafeInteger(n) && n >= 0)) fail();
  requireSynchronousGuard(assertFence(), "Árvore persistente V2 indisponível.");
  if (db.isTransaction !== true) fail();
  assertPersistentRowMultisetSchemaV2(db);
  const capability = Object.freeze({ version: 2, tree });
  states.set(capability, { db, key: Buffer.from(integrityKey), namespace, tree, assertFence, maxRows, maxRowBytes, closed: false, emptyHashes: new Map(), frontierReads: new Map(),
    nodeRead: db.prepare("SELECT hash,row_count FROM posta_main_v2_tree_nodes WHERE tree=? AND prefix=?"),
    leafRead: db.prepare("SELECT row_image,row_count FROM posta_main_v2_tree_rows WHERE tree=? AND row_key=?"),
  });
  return capability;
}
export function initializePersistentRowMultisetV2(capability) {
  const state = stateFor(capability), root = empty(state, 0);
  if (state.db.prepare("SELECT 1 FROM posta_main_v2_tree_roots WHERE tree=?").get(state.tree) ||
    state.db.prepare("SELECT 1 FROM posta_main_v2_tree_rows WHERE tree=? LIMIT 1").get(state.tree) ||
    state.db.prepare("SELECT 1 FROM posta_main_v2_tree_nodes WHERE tree=? LIMIT 1").get(state.tree)) fail();
  state.db.prepare("INSERT INTO posta_main_v2_tree_roots VALUES(?,?,?,?,0)").run(state.tree, state.namespace, root.hash, 0);
  stateFor(capability); return Object.freeze({ ...root, distinct: 0 });
}
function rootFor(state, expected) {
  if (!nodeValid(expected) || !Number.isSafeInteger(expected.distinct) || expected.distinct < 0 || expected.distinct > expected.count) fail();
  const row = state.db.prepare("SELECT namespace,hash,row_count,distinct_count FROM posta_main_v2_tree_roots WHERE tree=?").get(state.tree);
  if (!row || row.namespace !== state.namespace || row.hash !== expected.hash || row.row_count !== expected.count || row.distinct_count !== expected.distinct) fail();
  return { hash: row.hash, count: row.row_count, distinct: row.distinct_count };
}
function getNode(state, prefix) {
  const row = state.nodeRead.get(state.tree, prefix);
  if (!row) return empty(state, prefix.length);
  const result = { hash: row.hash, count: row.row_count };
  if (!nodeValid(result) || !result.count) fail();
  return result;
}
function inspectPath(state, row, root) {
  const key = macV2(state.key, "posta/main-v2/row-key", state.namespace, row), path = bits(key);
  const stored = state.leafRead.get(state.tree, key);
  if (stored && (!(stored.row_image instanceof Uint8Array) || !Buffer.from(stored.row_image).equals(row) || !Number.isSafeInteger(stored.row_count) || stored.row_count < 1)) fail();
  const count = stored?.row_count ?? 0, siblings = [];
  let node = leaf(state, key, row, count);
  if (!same(node, getNode(state, path))) fail();
  for (let depth = 256; depth > 0; depth--) {
    const prefix = path.slice(0, depth - 1), sibling = getNode(state, prefix + (path[depth - 1] === "0" ? "1" : "0"));
    siblings[depth - 1] = sibling;
    node = path[depth - 1] === "0" ? branch(state, prefix, node, sibling) : branch(state, prefix, sibling, node);
    if (!same(node, getNode(state, prefix))) fail();
  }
  if (!same(root, node)) fail();
  return { key, path, count, siblings };
}
export function verifyPersistentRowMultisetRowV2(capability, expected, row) {
  const state = stateFor(capability);
  if (!(row instanceof Uint8Array) || row.byteLength > state.maxRowBytes) fail();
  const root = rootFor(state, expected), result = inspectPath(state, Buffer.from(row), root);
  stateFor(capability); return Object.freeze({ count: result.count });
}
// Joint membership/absence proof. The database may omit a frontier node: that
// becomes the canonical empty subtree and necessarily fails the authenticated
// root comparison when a nonempty subtree was omitted. SQL completeness is not
// assumed. This keeps the existing V2 root algorithm and batches point lookups.
export function verifyPersistentRowMultisetRowsV2(capability, expected, rows) {
  const state = stateFor(capability), root = rootFor(state, expected);
  if (!Array.isArray(rows) || rows.length > 256) fail();
  if (!rows.length) return Object.freeze([]);
  const queries = new Map(), original = [];
  for (const input of rows) {
    if (!(input instanceof Uint8Array) || input.byteLength > state.maxRowBytes) fail();
    const row = Buffer.from(input), key = macV2(state.key, "posta/main-v2/row-key", state.namespace, row), prior = queries.get(key);
    if (prior && !prior.row.equals(row)) fail();
    if (!prior) {
      const stored = state.leafRead.get(state.tree, key);
      if (stored && (!(stored.row_image instanceof Uint8Array) || !Buffer.from(stored.row_image).equals(row) || !Number.isSafeInteger(stored.row_count) || stored.row_count < 1)) fail();
      queries.set(key, { key, path: bits(key), row, count: stored?.row_count ?? 0 });
    }
    original.push(key);
  }
  const frontier = [], plans = new Map();
  function plan(prefix, values) {
    if (!values.length) { frontier.push(prefix); return; }
    if (prefix.length === 256) { if (values.length !== 1) fail(); plans.set(prefix, values[0]); return; }
    plans.set(prefix, true);
    plan(`${prefix}0`, values.filter(value => value.path[prefix.length] === "0"));
    plan(`${prefix}1`, values.filter(value => value.path[prefix.length] === "1"));
  }
  plan("", [...queries.values()]);
  const proof = new Map();
  for (let start = 0; start < frontier.length; start += 512) {
    stateFor(capability); const batch = frontier.slice(start, start + 512), allowed = new Set(batch);
    let read = state.frontierReads.get(batch.length);
    if (!read) {
      read = state.db.prepare(`SELECT prefix,hash,row_count FROM posta_main_v2_tree_nodes WHERE tree=? AND prefix IN (${batch.map(() => "?").join(",")})`);
      state.frontierReads.set(batch.length, read);
    }
    for (const stored of read.all(state.tree, ...batch)) {
      const node = { hash: stored.hash, count: stored.row_count };
      if (!allowed.has(stored.prefix) || proof.has(stored.prefix) || !nodeValid(node) || node.count < 1) fail();
      proof.set(stored.prefix, node);
    }
  }
  let visited = 0;
  function reconstruct(prefix) {
    if (++visited % 512 === 0) stateFor(capability);
    const item = plans.get(prefix);
    if (!item) return proof.get(prefix) ?? empty(state, prefix.length);
    if (prefix.length === 256) return leaf(state, item.key, item.row, item.count);
    return branch(state, prefix, reconstruct(`${prefix}0`), reconstruct(`${prefix}1`));
  }
  if (!same(root, reconstruct(""))) fail();
  stateFor(capability); return Object.freeze(original.map(key => Object.freeze({ count: queries.get(key).count })));
}
export function auditPersistentRowMultisetV2(capability, expected) {
  const state = stateFor(capability), root = rootFor(state, expected), prefixes = new Set();
  const rows = state.db.prepare("SELECT row_key,row_image,row_count FROM posta_main_v2_tree_rows WHERE tree=?").all(state.tree);
  if (rows.length !== root.distinct || rows.length > state.maxRows) fail();
  let count = 0;
  for (const row of rows) {
    stateFor(capability);
    if (!(row.row_image instanceof Uint8Array) || row.row_image.byteLength > state.maxRowBytes) fail();
    const inspected = inspectPath(state, Buffer.from(row.row_image), root);
    if (row.row_key !== inspected.key || row.row_count !== inspected.count) fail();
    count += inspected.count;
    for (let depth = 0; depth <= 256; depth++) prefixes.add(inspected.path.slice(0, depth));
  }
  const nodes = state.db.prepare("SELECT prefix FROM posta_main_v2_tree_nodes WHERE tree=?").all(state.tree);
  if (count !== root.count || nodes.length !== prefixes.size || nodes.some(row => !prefixes.has(row.prefix))) fail();
  stateFor(capability); return true;
}
export function applyPersistentRowChangesV2(capability, expected, changes) {
  const state = stateFor(capability); let root = rootFor(state, expected);
  if (!Array.isArray(changes) || changes.length > state.maxRows * 2 + 1) fail();
  const marker = `posta_tree_${randomUUID().replaceAll("-", "")}`;
  state.db.exec(`SAVEPOINT ${marker}`);
  try {
    const upsertNode = state.db.prepare("INSERT INTO posta_main_v2_tree_nodes VALUES(?,?,?,?) ON CONFLICT(tree,prefix) DO UPDATE SET hash=excluded.hash,row_count=excluded.row_count");
    const deleteNode = state.db.prepare("DELETE FROM posta_main_v2_tree_nodes WHERE tree=? AND prefix=?");
    const writeNode = (prefix, node) => node.count ? upsertNode.run(state.tree, prefix, node.hash, node.count) : deleteNode.run(state.tree, prefix);
    for (const change of changes) {
      stateFor(capability);
      if (!change || !["insert", "delete"].includes(change.kind) || !(change.row instanceof Uint8Array) || change.row.byteLength > state.maxRowBytes) fail();
      const row = Buffer.from(change.row), prior = inspectPath(state, row, root);
      const delta = change.kind === "insert" ? 1 : -1, count = prior.count + delta;
      if (count < 0 || root.count + delta > state.maxRows) fail();
      if (count) state.db.prepare("INSERT INTO posta_main_v2_tree_rows VALUES(?,?,?,?) ON CONFLICT(tree,row_key) DO UPDATE SET row_count=excluded.row_count").run(state.tree, prior.key, row, count);
      else state.db.prepare("DELETE FROM posta_main_v2_tree_rows WHERE tree=? AND row_key=?").run(state.tree, prior.key);
      let node = leaf(state, prior.key, row, count); writeNode(prior.path, node);
      for (let depth = 256; depth > 0; depth--) {
        const prefix = prior.path.slice(0, depth - 1), sibling = prior.siblings[depth - 1];
        node = prior.path[depth - 1] === "0" ? branch(state, prefix, node, sibling) : branch(state, prefix, sibling, node);
        writeNode(prefix, node);
      }
      const distinct = root.distinct + (prior.count === 0 ? 1 : count === 0 ? -1 : 0);
      const changed = state.db.prepare("UPDATE posta_main_v2_tree_roots SET hash=?,row_count=?,distinct_count=? WHERE tree=? AND hash=? AND row_count=? AND distinct_count=?")
        .run(node.hash, node.count, distinct, state.tree, root.hash, root.count, root.distinct);
      if (changed.changes !== 1) fail();
      root = { ...node, distinct };
    }
    stateFor(capability); state.db.exec(`RELEASE ${marker}`);
    return Object.freeze(root);
  } catch (error) {
    // Only a still-owned private transaction may be rolled back. If the fence
    // is gone, containment/recovery owns cleanup rather than this helper.
    try { stateFor(capability); state.db.exec(`ROLLBACK TO ${marker}; RELEASE ${marker}`); } catch {}
    throw error;
  }
}
// Preserve serial event semantics, but persist only each row's final count.
// Even a net-zero image must prove its initial count and pass every prefix
// count/capacity check. No SQL table scan or asynchronous boundary is used.
export function applyPersistentRowNetChangesV2(capability, expected, changes) {
  const state = stateFor(capability); let root = rootFor(state, expected);
  if (!Array.isArray(changes) || changes.length > state.maxRows * 2 + 1) fail();
  const marker = `posta_tree_net_${randomUUID().replaceAll("-", "")}`;
  state.db.exec(`SAVEPOINT ${marker}`);
  try {
    const groups = new Map(), sequence = [];
    for (const change of changes) {
      stateFor(capability);
      if (!change || !["insert", "delete"].includes(change.kind) || !(change.row instanceof Uint8Array) || change.row.byteLength > state.maxRowBytes) fail();
      const row = Buffer.from(change.row), key = macV2(state.key, "posta/main-v2/row-key", state.namespace, row);
      let item = groups.get(key);
      if (item && !item.row.equals(row)) fail();
      if (!item) { item = { row, initial: 0, count: 0 }; groups.set(key, item); }
      sequence.push({ item, delta: change.kind === "insert" ? 1 : -1 });
    }
    // No repeated image means there is nothing to collapse. Preserve the
    // existing single-pass path rather than adding a redundant joint proof.
    if (groups.size === sequence.length) {
      const result = applyPersistentRowChangesV2(capability, expected,
        sequence.map(({ item, delta }) => ({ kind: delta === 1 ? "insert" : "delete", row: item.row })));
      stateFor(capability); state.db.exec(`RELEASE ${marker}`); return result;
    }
    const rows = [...groups.values()];
    for (let offset = 0; offset < rows.length; offset += 256) {
      const batch = rows.slice(offset, offset + 256);
      const proof = verifyPersistentRowMultisetRowsV2(capability, expected, batch.map(item => item.row));
      for (let i = 0; i < batch.length; i++) batch[i].initial = batch[i].count = proof[i].count;
    }
    let total = root.count;
    for (const { item, delta } of sequence) {
      stateFor(capability);
      item.count += delta; total += delta;
      if (!Number.isSafeInteger(item.count) || item.count < 0 || !Number.isSafeInteger(total) || total < 0 || total > state.maxRows) fail();
    }
    const upsertNode = state.db.prepare("INSERT INTO posta_main_v2_tree_nodes VALUES(?,?,?,?) ON CONFLICT(tree,prefix) DO UPDATE SET hash=excluded.hash,row_count=excluded.row_count");
    const deleteNode = state.db.prepare("DELETE FROM posta_main_v2_tree_nodes WHERE tree=? AND prefix=?");
    const upsertRow = state.db.prepare("INSERT INTO posta_main_v2_tree_rows VALUES(?,?,?,?) ON CONFLICT(tree,row_key) DO UPDATE SET row_count=excluded.row_count");
    const deleteRow = state.db.prepare("DELETE FROM posta_main_v2_tree_rows WHERE tree=? AND row_key=?");
    const updateRoot = state.db.prepare("UPDATE posta_main_v2_tree_roots SET hash=?,row_count=?,distinct_count=? WHERE tree=? AND hash=? AND row_count=? AND distinct_count=?");
    const writeNode = (prefix, node) => node.count ? upsertNode.run(state.tree, prefix, node.hash, node.count) : deleteNode.run(state.tree, prefix);
    for (const item of rows) {
      stateFor(capability); if (item.count === item.initial) continue;
      const prior = inspectPath(state, item.row, root);
      if (prior.count !== item.initial) fail();
      if (item.count) upsertRow.run(state.tree, prior.key, item.row, item.count);
      else deleteRow.run(state.tree, prior.key);
      let node = leaf(state, prior.key, item.row, item.count); writeNode(prior.path, node);
      for (let depth = 256; depth > 0; depth--) {
        const prefix = prior.path.slice(0, depth - 1), sibling = prior.siblings[depth - 1];
        node = prior.path[depth - 1] === "0" ? branch(state, prefix, node, sibling) : branch(state, prefix, sibling, node);
        writeNode(prefix, node);
      }
      const distinct = root.distinct + (prior.count === 0 ? 1 : item.count === 0 ? -1 : 0);
      if (updateRoot.run(node.hash, node.count, distinct, state.tree, root.hash, root.count, root.distinct).changes !== 1) fail();
      root = { ...node, distinct };
    }
    if (root.count !== total) fail();
    stateFor(capability); rootFor(state, root); state.db.exec(`RELEASE ${marker}`);
    return Object.freeze(root);
  } catch (error) {
    try { stateFor(capability); state.db.exec(`ROLLBACK TO ${marker}; RELEASE ${marker}`); } catch {}
    throw error;
  }
}
export function closePersistentRowMultisetV2(capability) {
  const state = states.get(capability); if (!state || state.closed) return;
  state.closed = true; state.key.fill(0);
}
