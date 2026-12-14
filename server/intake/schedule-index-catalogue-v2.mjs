import { DatabaseSync } from "node:sqlite";
import { canonicalRowV2, frameV2, macV2 } from "./authenticated-row-multiset-v2.mjs";
import { installOrderedIndexSchemaV2, openOrderedIndexV2, initializeOrderedIndexV2, applyOrderedIndexChangesV2,
  auditOrderedIndexEntriesV2, auditOrderedIndexV2, snapshotOrderedIndexV2, closeOrderedIndexV2, encodeOrderedTextTupleV2 } from "./ordered-index-v2.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { inspectReadSetIndexDefinitionsV2, readSetPrefixV2, encodeTypedIndexTupleV2 } from "./readset-index-catalogue-v2.mjs";

export const SCHEDULE_INDEX_DEFINITIONS_V2 = Object.freeze([
  Object.freeze({ id: "revision_members_v1", table: "campaign_revision_members", fields: Object.freeze(["revision", "contact"]) }),
  Object.freeze({ id: "schedule_intents_v1", table: "campaign_schedule_intents", fields: Object.freeze(["tenant", "due_at", "id"]) }),
]);
const fail = () => { throw new Error("Catálogo de índices de agenda indisponível."); };
const quote = name => { if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) fail(); return `"${name}"`; };
export function decodeCanonicalRowV2(bytes) {
  if (!(bytes instanceof Uint8Array)) fail(); const data = Buffer.from(bytes), cells = [];
  function part(source, offset) {
    if (offset + 4 > source.length) fail(); const length = source.readUInt32BE(offset), end = offset + 4 + length;
    if (end > source.length) fail(); return { value: source.subarray(offset + 4, end), next: end };
  }
  for (let offset = 0; offset < data.length;) {
    const cell = part(data, offset), type = part(cell.value, 0), value = part(cell.value, type.next);
    if (value.next !== cell.value.length) fail();
    const tag = type.value.toString("ascii"); if (!Buffer.from(tag, "ascii").equals(type.value) || !["null", "text", "blob", "integer"].includes(tag)) fail();
    if (tag === "null" && value.value.length) fail();
    cells.push({ type: tag, value: tag === "null" ? null : Buffer.from(value.value) }); offset = cell.next;
  }
  if (!cells.length || !canonicalRowV2(cells).equals(data)) fail(); return cells;
}
export function strictIndexTextV2(cell) {
  if (!cell || cell.type !== "text" || !(cell.value instanceof Uint8Array)) fail();
  const bytes = Buffer.from(cell.value), text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (!text.isWellFormed() || !Buffer.from(text).equals(bytes)) fail(); return text;
}
export function canonicalDueAtV2(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) fail();
  const time = Date.parse(value); if (!Number.isFinite(time) || new Date(time).toISOString() !== value) fail(); return value;
}
export function inspectScheduleIndexDefinitionsV2(db) {
  const available = SCHEDULE_INDEX_DEFINITIONS_V2.map(def => !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(def.table));
  // Generic V1 reconstruction fixtures can lack both application tables. Such
  // a database cannot answer schedule index queries or obtain V3 admission.
  if (available.every(value => !value)) return inspectReadSetIndexDefinitionsV2(db);
  if (available.some(value => !value)) fail();
  return SCHEDULE_INDEX_DEFINITIONS_V2.map(def => {
    const columns = db.prepare(`PRAGMA main.table_xinfo(${quote(def.table)})`).all();
    const positions = def.fields.map(name => columns.findIndex(column => column.name === name));
    if (positions.some(i => i < 0) || columns.some(column => ![0, 2, 3].includes(column.hidden))) fail();
    return { ...def, columns, positions };
  }).concat(inspectReadSetIndexDefinitionsV2(db));
}
export function scheduleIndexCatalogHashV2(key, scope, definitions) {
  return macV2(key, "posta/main-v2/schedule-index-catalog/v1", scope,
    ...definitions.map(def => frameV2([def.id, def.table, def.distinctRows ? "typed-distinct/v1" : "text-unique/v1", def.secret || "", def.nocase || "", ...def.fields, ...def.positions.map(String)])));
}
export function scheduleIndexEntryV2({ key, scope, definition, row, kind = "insert" }) {
  const cells = decodeCanonicalRowV2(row);
  if (cells.length !== definition.columns.length) fail();
  const namespace = macV2(key, "posta/main-v2/table-context", scope, definition.table);
  const primaryKey = macV2(key, "posta/main-v2/row-key", namespace, row);
  if (definition.distinctRows) return { kind, key: readSetPrefixV2({ key, scope, definition, cells: definition.positions.map(index => cells[index]) }) +
    encodeTypedIndexTupleV2([{ type: "text", value: Buffer.from(primaryKey) }]), primaryKey, row };
  const components = definition.positions.map(index => strictIndexTextV2(cells[index]));
  if (definition.id === "schedule_intents_v1") canonicalDueAtV2(components[1]);
  return { kind, key: encodeOrderedTextTupleV2(components), primaryKey, row };
}
export function openScheduleIndexV2({ db, key, scope, definition, catalogHash, assertFence, maxRows, maxBytes }) {
  return openOrderedIndexV2({ db, integrityKey: key, namespace: macV2(key, "posta/main-v2/schedule-index-context", scope, catalogHash, definition.id),
    indexId: definition.id, assertFence, maxEntries: Math.max(1, maxRows), maxRowBytes: maxBytes });
}
export function* scanScheduleIndexRowsV2(db, definition) {
  const projection = definition.columns.flatMap((column, i) => [`typeof(${quote(column.name)}) t${i}`, `CAST(${quote(column.name)} AS BLOB) v${i}`]).join(",");
  for (const row of db.prepare(`SELECT ${projection} FROM main.${quote(definition.table)} NOT INDEXED`).iterate())
    yield canonicalRowV2(definition.columns.map((_, i) => ({ type: row[`t${i}`], value: row[`v${i}`] })));
}
function* entriesFor(sourceDb, definition, key, scope, assertFence) {
  const seen = new Map();
  for (const row of scanScheduleIndexRowsV2(sourceDb, definition)) {
    requireSynchronousGuard(assertFence(), "Catálogo de índices de agenda indisponível.");
    const entry = scheduleIndexEntryV2({ key, scope, definition, row });
    if (definition.distinctRows && seen.has(entry.key)) { if (!seen.get(entry.key).equals(row)) fail(); continue; }
    if (definition.distinctRows) seen.set(entry.key, row);
    yield entry;
  }
}
export function auditInstalledScheduleIndexesV2({ sourceDb, key, scope, assertFence, maxRows, maxBytes }) {
  const definitions = inspectScheduleIndexDefinitionsV2(sourceDb), catalogHash = scheduleIndexCatalogHashV2(key, scope, definitions), indexes = [];
  for (const definition of definitions) {
    const index = openScheduleIndexV2({ db: sourceDb, key, scope, definition, catalogHash, assertFence, maxRows, maxBytes });
    try {
      const root = auditOrderedIndexEntriesV2(index, entriesFor(sourceDb, definition, key, scope, assertFence));
      indexes.push({ id: definition.id, ...root });
    } finally { closeOrderedIndexV2(index); }
  }
  return {catalogHash, indexes};
}
export function buildScheduleIndexesV2({ sourceDb, storeDb, key, scope, assertFence, maxRows, maxBytes }) {
  const definitions = inspectScheduleIndexDefinitionsV2(sourceDb), catalogHash = scheduleIndexCatalogHashV2(key, scope, definitions), indexes = [];
  for (const definition of definitions) {
    const index = openScheduleIndexV2({ db: storeDb, key, scope, definition, catalogHash, assertFence, maxRows, maxBytes });
    try {
      let root = initializeOrderedIndexV2(index);
      for (const entry of entriesFor(sourceDb, definition, key, scope, assertFence)) {
        root = applyOrderedIndexChangesV2(index, root, [entry]);
      }
      auditOrderedIndexV2(index, root); indexes.push({ id: definition.id, ...root });
    } finally { closeOrderedIndexV2(index); }
  }
  return { catalogHash, indexes };
}
export function rebuildScheduleIndexesV2(options) {
  const storeDb = new DatabaseSync(":memory:");
  try { storeDb.exec("BEGIN"); installOrderedIndexSchemaV2({ db: storeDb, assertFence: options.assertFence }); return buildScheduleIndexesV2({ ...options, storeDb }); }
  finally { storeDb.close(); }
}
export function snapshotScheduleIndexesV2({ db, key, scope, assertFence, maxRows, maxBytes }) {
  const definitions = inspectScheduleIndexDefinitionsV2(db), catalogHash = scheduleIndexCatalogHashV2(key, scope, definitions), indexes = [];
  const ids = new Set(definitions.map(def => def.id));
  const stored = db.prepare("SELECT index_id FROM posta_main_v2_index_roots NOT INDEXED").all();
  if (stored.length !== ids.size || stored.some(row => !ids.has(row.index_id))) fail();
  for (const definition of definitions) {
    const index = openScheduleIndexV2({ db, key, scope, definition, catalogHash, assertFence, maxRows, maxBytes });
    try { indexes.push({ id: definition.id, ...snapshotOrderedIndexV2(index) }); } finally { closeOrderedIndexV2(index); }
  }
  return { catalogHash, indexes };
}
