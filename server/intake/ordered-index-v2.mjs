// Authenticated ordered treap, with deterministic keyed priorities. SQLite is
// only a point-addressed node store; range enumeration never trusts SQL ORDER,
// LIMIT, or a secondary SQLite index to prove completeness.
import { randomUUID } from "node:crypto";
import { macV2 } from "./authenticated-row-multiset-v2.mjs";
import { parseStrictJson } from "./strict-json.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";

export const ORDERED_INDEX_V2_SQL = Object.freeze({
  posta_main_v2_index_roots: "CREATE TABLE posta_main_v2_index_roots(index_id TEXT PRIMARY KEY,namespace TEXT NOT NULL,root_ref TEXT) WITHOUT ROWID",
  posta_main_v2_index_nodes: "CREATE TABLE posta_main_v2_index_nodes(index_id TEXT NOT NULL,entry_key TEXT NOT NULL,primary_key TEXT NOT NULL,row_image BLOB NOT NULL,left_ref TEXT,right_ref TEXT,min_key TEXT NOT NULL,max_key TEXT NOT NULL,item_count INTEGER NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(index_id,entry_key)) WITHOUT ROWID",
});
const states = new WeakMap(), hash = /^[0-9a-f]{64}$/, hex = /^(?:[0-9a-f]{2})+$/;
const fail = () => { throw new Error("Índice autenticado indisponível."); };
const refFields = ["key", "hash", "min", "max", "count"];
const encodeRef = ref => ref === null ? null : JSON.stringify(refFields.map(name => ref[name]));
function validKey(value, max = 8192) { return typeof value === "string" && value.length <= max * 2 && hex.test(value); }
function validRef(ref, state) {
  if (ref === null) return true;
  return ref && Object.keys(ref).length === 5 && validKey(ref.key, state.maxKeyBytes) && validKey(ref.min, state.maxKeyBytes) && validKey(ref.max, state.maxKeyBytes) &&
    typeof ref.hash === "string" && hash.test(ref.hash) && ref.min <= ref.key && ref.key <= ref.max && Number.isSafeInteger(ref.count) && ref.count > 0 && ref.count <= state.maxEntries;
}
function decodeRef(value, state) {
  if (value === null) return null;
  if (typeof value !== "string" || Buffer.byteLength(value) > state.maxKeyBytes * 6 + 1024) fail();
  const fields = parseStrictJson(Buffer.from(value), { maxBytes: state.maxKeyBytes * 6 + 1024, maxDepth: 2 });
  if (!Array.isArray(fields) || fields.length !== 5) fail();
  const ref = Object.fromEntries(refFields.map((name, i) => [name, fields[i]]));
  if (!validRef(ref, state)) fail(); return ref;
}
function priority(state, key) { return macV2(state.key, "posta/main-v2/index-priority", state.namespace, state.indexId, key); }
function beforePriority(state, a, b) { const x = priority(state, a), y = priority(state, b); return x < y || (x === y && a < b); }
function digestRoot(state, ref) { return macV2(state.key, "posta/main-v2/index-root", state.namespace, state.indexId, encodeRef(ref) ?? "empty"); }
function summarize(state, key, primaryKey, row, left, right) {
  if (!validKey(key, state.maxKeyBytes) || typeof primaryKey !== "string" || !hash.test(primaryKey) || !(row instanceof Uint8Array) || row.byteLength > state.maxRowBytes ||
    !validRef(left, state) || !validRef(right, state) || (left && left.max >= key) || (right && right.min <= key)) fail();
  const count = 1 + (left?.count ?? 0) + (right?.count ?? 0), min = left?.min ?? key, max = right?.max ?? key;
  if (!Number.isSafeInteger(count) || count > state.maxEntries) fail();
  const digest = macV2(state.key, "posta/main-v2/index-node", state.namespace, state.indexId, key, primaryKey, row,
    priority(state, key), encodeRef(left) ?? "empty", encodeRef(right) ?? "empty", min, max, String(count));
  return { key, hash: digest, min, max, count };
}
function sameRef(a, b) { return encodeRef(a) === encodeRef(b); }
function check(state) {
  if (state.closed) fail(); requireSynchronousGuard(state.assertFence(), "Índice autenticado indisponível.");
  if (state.db.isTransaction !== true) fail();
}
function stateFor(capability) { const state = states.get(capability); if (!state) fail(); check(state); return state; }
export function installOrderedIndexSchemaV2({ db, assertFence }) {
  requireSynchronousGuard(assertFence(), "Índice autenticado indisponível."); if (db.isTransaction !== true) fail();
  for (const sql of Object.values(ORDERED_INDEX_V2_SQL)) db.exec(sql);
}
export function assertOrderedIndexSchemaV2(db) {
  for (const [name, sql] of Object.entries(ORDERED_INDEX_V2_SQL)) if (db.prepare("SELECT sql FROM main.sqlite_schema WHERE name=?").get(name)?.sql !== sql) fail();
  return true;
}
export function openOrderedIndexV2({ db, integrityKey, namespace, indexId, assertFence, maxEntries = 1000000, maxKeyBytes = 8192, maxRowBytes = 1000000, maxDepth = 128 }) {
  if (!(integrityKey instanceof Uint8Array) || integrityKey.byteLength !== 32 || typeof namespace !== "string" || !namespace || namespace.length > 1024 ||
    typeof indexId !== "string" || !/^[a-z_][a-z0-9_]{0,127}$/.test(indexId) || typeof assertFence !== "function" ||
    ![maxEntries, maxKeyBytes, maxRowBytes, maxDepth].every(n => Number.isSafeInteger(n) && n > 0) || maxDepth > 256) fail();
  const state = { db, key: Buffer.from(integrityKey), namespace, indexId, assertFence, maxEntries, maxKeyBytes, maxRowBytes, maxDepth, closed: false };
  try { check(state); assertOrderedIndexSchemaV2(db); const capability = Object.freeze({ indexId, version: 2 }); states.set(capability, state); return capability; }
  catch (error) { state.key.fill(0); throw error; }
}
export function initializeOrderedIndexV2(capability) {
  const state = stateFor(capability);
  if (state.db.prepare("SELECT 1 FROM posta_main_v2_index_nodes WHERE index_id=? LIMIT 1").get(state.indexId)) fail();
  state.db.prepare("INSERT INTO posta_main_v2_index_roots VALUES(?,?,NULL)").run(state.indexId, state.namespace);
  return Object.freeze({ root: digestRoot(state, null), count: 0 });
}
export function snapshotOrderedIndexV2(capability) {
  const state = stateFor(capability), row = state.db.prepare("SELECT namespace,root_ref FROM posta_main_v2_index_roots WHERE index_id=?").get(state.indexId);
  if (!row || row.namespace !== state.namespace) fail();
  const ref = decodeRef(row.root_ref, state); return Object.freeze({ root: digestRoot(state, ref), count: ref?.count ?? 0 });
}
function rootFor(state, expected) {
  if (!expected || typeof expected.root !== "string" || !hash.test(expected.root) || !Number.isSafeInteger(expected.count) || expected.count < 0 || expected.count > state.maxEntries) fail();
  const row = state.db.prepare("SELECT namespace,root_ref FROM posta_main_v2_index_roots WHERE index_id=?").get(state.indexId);
  if (!row || row.namespace !== state.namespace) fail();
  const ref = decodeRef(row.root_ref, state);
  if (digestRoot(state, ref) !== expected.root || (ref?.count ?? 0) !== expected.count) fail(); return ref;
}
function load(state, ref) {
  check(state); if (!ref || !validRef(ref, state)) fail();
  const row = state.db.prepare("SELECT * FROM posta_main_v2_index_nodes WHERE index_id=? AND entry_key=?").get(state.indexId, ref.key);
  if (!row) fail();
  const left = decodeRef(row.left_ref, state), right = decodeRef(row.right_ref, state);
  const actual = summarize(state, row.entry_key, row.primary_key, row.row_image, left, right);
  if (!sameRef(actual, ref) || row.min_key !== actual.min || row.max_key !== actual.max || row.item_count !== actual.count || row.hash !== actual.hash ||
    (left && beforePriority(state, left.key, ref.key)) || (right && beforePriority(state, right.key, ref.key))) fail();
  return { key: row.entry_key, primaryKey: row.primary_key, row: Buffer.from(row.row_image), left, right };
}
function persist(state, node) {
  const ref = summarize(state, node.key, node.primaryKey, node.row, node.left, node.right);
  if ((node.left && beforePriority(state, node.left.key, node.key)) || (node.right && beforePriority(state, node.right.key, node.key))) fail();
  state.db.prepare("INSERT INTO posta_main_v2_index_nodes VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(index_id,entry_key) DO UPDATE SET primary_key=excluded.primary_key,row_image=excluded.row_image,left_ref=excluded.left_ref,right_ref=excluded.right_ref,min_key=excluded.min_key,max_key=excluded.max_key,item_count=excluded.item_count,hash=excluded.hash")
    .run(state.indexId, node.key, node.primaryKey, node.row, encodeRef(node.left), encodeRef(node.right), ref.min, ref.max, ref.count, ref.hash);
  return ref;
}
function insert(state, ref, entry, depth = 0) {
  if (depth > state.maxDepth) fail();
  if (ref === null) return persist(state, { ...entry, left: null, right: null });
  const node = load(state, ref); if (entry.key === node.key) fail();
  if (entry.key < node.key) {
    const left = insert(state, node.left, entry, depth + 1);
    if (beforePriority(state, left.key, node.key)) {
      const child = load(state, left), right = persist(state, { ...node, left: child.right });
      return persist(state, { ...child, right });
    }
    return persist(state, { ...node, left });
  }
  const right = insert(state, node.right, entry, depth + 1);
  if (beforePriority(state, right.key, node.key)) {
    const child = load(state, right), left = persist(state, { ...node, right: child.left });
    return persist(state, { ...child, left });
  }
  return persist(state, { ...node, right });
}
function merge(state, left, right, depth) {
  if (depth > state.maxDepth) fail();
  if (!left) return right; if (!right) return left;
  if (beforePriority(state, left.key, right.key)) {
    const node = load(state, left); return persist(state, { ...node, right: merge(state, node.right, right, depth + 1) });
  }
  const node = load(state, right); return persist(state, { ...node, left: merge(state, left, node.left, depth + 1) });
}
function remove(state, ref, entry, depth = 0) {
  if (!ref || depth > state.maxDepth) fail();
  const node = load(state, ref);
  if (entry.key === node.key) {
    if (entry.primaryKey !== node.primaryKey || !Buffer.from(entry.row).equals(node.row)) fail();
    const result = merge(state, node.left, node.right, depth + 1);
    state.db.prepare("DELETE FROM posta_main_v2_index_nodes WHERE index_id=? AND entry_key=?").run(state.indexId, node.key); return result;
  }
  return entry.key < node.key ? persist(state, { ...node, left: remove(state, node.left, entry, depth + 1) }) : persist(state, { ...node, right: remove(state, node.right, entry, depth + 1) });
}
export function applyOrderedIndexChangesV2(capability, expected, changes) {
  const state = stateFor(capability); let root = rootFor(state, expected);
  if (!Array.isArray(changes) || changes.length > state.maxEntries * 2 + 1) fail();
  const marker = `posta_index_${randomUUID().replaceAll("-", "")}`; state.db.exec(`SAVEPOINT ${marker}`);
  try {
    for (const change of changes) {
      check(state);
      if (!change || !["insert", "delete"].includes(change.kind) || !validKey(change.key, state.maxKeyBytes) || typeof change.primaryKey !== "string" ||
        !hash.test(change.primaryKey) || !(change.row instanceof Uint8Array) || change.row.byteLength > state.maxRowBytes) fail();
      root = change.kind === "insert" ? insert(state, root, change) : remove(state, root, change);
    }
    state.db.prepare("UPDATE posta_main_v2_index_roots SET root_ref=? WHERE index_id=? AND namespace=?").run(encodeRef(root), state.indexId, state.namespace);
    check(state); state.db.exec(`RELEASE ${marker}`); return Object.freeze({ root: digestRoot(state, root), count: root?.count ?? 0 });
  } catch (error) { try { check(state); state.db.exec(`ROLLBACK TO ${marker}; RELEASE ${marker}`); } catch {} throw error; }
}
export function auditOrderedIndexV2(capability, expected) {
  const state = stateFor(capability), root = rootFor(state, expected), seen = new Set();
  function walk(ref, depth = 0) {
    if (!ref) return; if (depth > state.maxDepth || seen.has(ref.key)) fail(); seen.add(ref.key);
    const node = load(state, ref); walk(node.left, depth + 1); walk(node.right, depth + 1);
  }
  walk(root);
  const keys = state.db.prepare("SELECT entry_key FROM posta_main_v2_index_nodes NOT INDEXED WHERE index_id=?").all(state.indexId);
  if (keys.length !== seen.size || keys.some(row => !seen.has(row.entry_key)) || seen.size !== expected.count) fail();
  return true;
}
// Reconstruct the expected treap solely from the business rows. The input order
// and rotation rule match insert(), including its intermediate depth limit.
// Audit the installed nodes against that independent root before returning.
export function auditOrderedIndexEntriesV2(capability, entries) {
  const state = stateFor(capability);
  let tree = null;
  const copies = [];
  function add(node, item, depth) {
    if (depth > state.maxDepth) fail();
    if (!node) return item;
    if (item.key === node.key) fail();
    const side = item.key < node.key ? "left" : "right";
    const other = side === "left" ? "right" : "left";
    const child = add(node[side], item, depth + 1);
    if (child.priority < node.priority || (child.priority === node.priority && child.key < node.key)) {
      node[side] = child[other];
      child[other] = node;
      return child;
    }
    node[side] = child;
    return node;
  }
  function fold(node, depth) {
    if (!node) return null;
    check(state);
    if (depth > state.maxDepth) fail();
    return summarize(state, node.key, node.primaryKey, node.row, fold(node.left, depth + 1), fold(node.right, depth + 1));
  }
  try {
    for (const {kind, key, primaryKey, row} of entries) {
      check(state);
      if (kind !== "insert" || copies.length >= state.maxEntries || !validKey(key, state.maxKeyBytes) ||
        typeof primaryKey !== "string" || !hash.test(primaryKey) || !(row instanceof Uint8Array) || row.byteLength > state.maxRowBytes) fail();
      const image = Buffer.from(row);
      copies.push(image);
      tree = add(tree, {key, primaryKey, row: image, priority: priority(state, key), left: null, right: null}, 0);
    }
    const ref = fold(tree, 0);
    const expected = Object.freeze({root: digestRoot(state, ref), count: copies.length});
    auditOrderedIndexV2(capability, expected);
    check(state);
    return expected;
  } finally {
    for (const image of copies) image.fill(0);
  }
}
export function encodeOrderedTextTupleV2(components) {
  if (!Array.isArray(components) || !components.length) fail();
  const bytes = [];
  for (const value of components) {
    if (typeof value !== "string" || !value.isWellFormed()) fail();
    for (const byte of Buffer.from(value, "utf8")) bytes.push(...(byte === 0 ? [0, 255] : [byte]));
    bytes.push(0, 0);
  }
  return Buffer.from(bytes).toString("hex");
}
function successor(prefix) {
  const bytes = Buffer.from(prefix, "hex");
  for (let i = bytes.length - 1; i >= 0; i--) if (bytes[i] !== 255) { bytes[i]++; return bytes.subarray(0, i + 1).toString("hex"); }
  fail();
}
function cursorBody(state, root, query, after) {
  return { version: 3, indexId: state.indexId, root, prefix: query.prefix, upper: query.upper, limit: query.limit, queryContext: query.queryContext, after };
}
function cursor(state, body) {
  const bytes = Buffer.from(JSON.stringify(body)); return `${bytes.toString("base64url")}.${macV2(state.key, "posta/main-v2/index-cursor", state.namespace, bytes)}`;
}
function queryFor(state, root, input) {
  if (!input || !validKey(input.prefix, state.maxKeyBytes) || (input.upperExclusive !== undefined && !validKey(input.upperExclusive, state.maxKeyBytes)) ||
    typeof input.queryContext !== "string" || Buffer.byteLength(input.queryContext) > 2048 || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 256) fail();
  const query = { prefix: input.prefix, upper: input.upperExclusive ?? successor(input.prefix), limit: input.limit, queryContext: input.queryContext, after: null };
  if (query.upper <= query.prefix || query.upper > successor(query.prefix)) fail();
  if(input.afterExclusive!==undefined){
    if(!validKey(input.afterExclusive,state.maxKeyBytes)||input.afterExclusive<query.prefix||input.afterExclusive>=query.upper||input.cursor!==undefined)fail();
    query.after=input.afterExclusive;
  }
  if (input.cursor !== undefined && input.cursor !== null) {
    if (typeof input.cursor !== "string" || input.cursor.length > 65536) fail();
    const parts = input.cursor.split("."); if (parts.length !== 2 || !hash.test(parts[1])) fail();
    const bytes = Buffer.from(parts[0], "base64url");
    if (bytes.toString("base64url") !== parts[0] || macV2(state.key, "posta/main-v2/index-cursor", state.namespace, bytes) !== parts[1]) fail();
    const body = parseStrictJson(bytes, { maxBytes: 32768, maxDepth: 2 });
    if (!body || body.version !== 3 || !validKey(body.after, state.maxKeyBytes) || body.after < query.prefix || body.after >= query.upper ||
      JSON.stringify(body) !== JSON.stringify(cursorBody(state, body.root, query, body.after))) fail();
    if (body.root !== root) throw Object.assign(new Error("Cursor do índice desatualizado."), { code: "INDEX_CURSOR_STALE" });
    query.after = body.after;
  }
  return query;
}
const outside = (ref, query) => ref.max < query.prefix || ref.min >= query.upper || (query.after !== null && ref.max <= query.after);
const eligible = (key, query) => key >= query.prefix && key < query.upper && (query.after === null || key > query.after);
export function pageOrderedIndexV2(capability, expected, input) {
  const state = stateFor(capability), root = rootFor(state, expected), query = queryFor(state, expected.root, input), found = [];
  function walk(ref, depth = 0) {
    if (!ref) return null; if (depth > state.maxDepth) fail();
    if (outside(ref, query) || found.length > query.limit) return { kind: "pruned", ref };
    const node = load(state, ref), left = walk(node.left, depth + 1);
    if (found.length <= query.limit && eligible(node.key, query)) found.push({ key: node.key, primaryKey: node.primaryKey, row: node.row.toString("hex") });
    const right = walk(node.right, depth + 1);
    return { kind: "node", key: node.key, primaryKey: node.primaryKey, row: node.row.toString("hex"), left, right };
  }
  const proof = walk(root), entries = found.slice(0, query.limit), next = found.length > query.limit ? cursor(state, cursorBody(state, expected.root, query, entries.at(-1).key)) : null;
  check(state); return { version: 2, indexId: state.indexId, root: expected.root, count: expected.count, entries, next, proof };
}
export function verifyOrderedIndexPageV2({ integrityKey, namespace, indexId, expected, query: input, page, maxEntries = 1000000, maxKeyBytes = 8192, maxRowBytes = 1000000, maxDepth = 128 }) {
  let state;
  try {
    if (!(integrityKey instanceof Uint8Array) || integrityKey.byteLength !== 32 || !page || page.version !== 2 || page.indexId !== indexId || page.root !== expected.root || page.count !== expected.count || !Array.isArray(page.entries)) return false;
    state = { key: Buffer.from(integrityKey), namespace, indexId, maxEntries, maxKeyBytes, maxRowBytes, maxDepth };
    const query = queryFor(state, expected.root, input), found = []; let visited = 0;
    function walk(proof, depth = 0) {
      if (proof === null) return null;
      if (!proof || depth > maxDepth || ++visited > (query.limit + 2) * (maxDepth + 1) * 4) fail();
      if (proof.kind === "pruned") {
        if (!validRef(proof.ref, state) || proof.ref === null || (!outside(proof.ref, query) && !(found.length > query.limit && proof.ref.min > found.at(-1).key))) fail();
        return proof.ref;
      }
      if (proof.kind !== "node" || typeof proof.row !== "string" || !/^(?:[0-9a-f]{2})*$/.test(proof.row) || proof.row.length > maxRowBytes * 2) fail();
      const left = walk(proof.left, depth + 1);
      if (found.length <= query.limit && eligible(proof.key, query)) found.push({ key: proof.key, primaryKey: proof.primaryKey, row: proof.row });
      const right = walk(proof.right, depth + 1), ref = summarize(state, proof.key, proof.primaryKey, Buffer.from(proof.row, "hex"), left, right);
      if ((left && beforePriority(state, left.key, proof.key)) || (right && beforePriority(state, right.key, proof.key))) fail();
      return ref;
    }
    const root = walk(page.proof);
    if (digestRoot(state, root) !== expected.root || (root?.count ?? 0) !== expected.count || JSON.stringify(page.entries) !== JSON.stringify(found.slice(0, query.limit))) return false;
    const next = found.length > query.limit ? cursor(state, cursorBody(state, expected.root, query, found[query.limit - 1].key)) : null;
    return page.next === next;
  } catch { return false; }
  finally { state?.key.fill(0); }
}
export function closeOrderedIndexV2(capability) { const state = states.get(capability); if (!state || state.closed) return; state.closed = true; state.key.fill(0); }
